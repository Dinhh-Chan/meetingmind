#!/usr/bin/env python3
"""Thử nghiệm lỗi cho MeetingMind (chạy trên máy dev, KHÔNG chạy trên production).

Cần: hệ thống chạy bằng docker compose kèm lớp phủ docs/fault-tests/docker-compose.test.yml
và dữ liệu demo (SEED_DEMO=1 node scripts/seed-demo.js). Đặt COMPOSE_FILE giống lúc
khởi động để script pause/stop đúng container, ví dụ:

    export COMPOSE_FILE=docker-compose.yml:docs/fault-tests/docker-compose.test.yml
    python3 docs/fault-tests/fault_test.py a --label after

Kịch bản:
  a  ai-service treo (docker pause), gửi 20 yêu cầu hỏi nguồn tri thức qua gateway.
     So sánh RESILIENCE_ENABLED=0 (before) với mặc định (after).
  b  integration-service dừng trong lúc PM duyệt công việc: core vẫn trả lời,
     tin chờ trong RabbitMQ, bật lại thì đồng bộ hết, không gửi trùng.
  c  tin "độc" (luôn lỗi khi xử lý): đếm số lần giao lại trong 60 giây và xem tin
     có vào hàng đợi lỗi (DLQ) không; kèm một tin tốt gửi ngay sau để đo có bị chặn không.

Kết quả ghi vào docs/fault-tests/results/<kịch bản>-<nhãn>.json.
"""
import argparse
import base64
import datetime as dt
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid

BASE = os.environ.get("MM_BASE", "http://localhost:3000")
RABBIT = os.environ.get("MM_RABBIT_API", "http://localhost:15672/api")
RABBIT_AUTH = os.environ.get("MM_RABBIT_AUTH", "guest:guest")
STUB = os.environ.get("MM_STUB", "http://localhost:8081")
ADMIN = os.environ.get("MM_ADMIN", "admin@demo.meetingmind.vn")
PASSWORD = os.environ.get("MM_PASSWORD", "Demo@2026")  # mật khẩu dữ liệu demo cục bộ
WORKSPACE = "MeetingMind Demo"
REVIEW_MEETING = "Review thiết kế trang thanh toán"
TASK_QUEUE = "integration.jobs.task-sync"
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "results")


def http(method, url, token=None, body=None, timeout=120, headers=None, auth=None):
    """Trả (mã HTTP, JSON hoặc None, mili giây). Không ném lỗi với 4xx/5xx."""
    if not url.startswith("http"):
        url = BASE + url
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    if auth:
        req.add_header("Authorization", "Basic " + base64.b64encode(auth.encode()).decode())
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw, code = r.read(), r.status
    except urllib.error.HTTPError as e:
        raw, code = e.read(), e.code
    except Exception as e:  # noqa: BLE001 - ghi lại cả lỗi mạng
        return 0, {"error": type(e).__name__, "message": str(e)}, round((time.perf_counter() - t0) * 1000)
    ms = round((time.perf_counter() - t0) * 1000)
    try:
        return code, json.loads(raw or b"null"), ms
    except ValueError:
        return code, {"raw": raw[:200].decode(errors="replace")}, ms


def compose(*args):
    subprocess.run(["docker", "compose", *args], check=True, capture_output=True)


def login():
    code, body, _ = http("POST", "/auth/login", body={"username": ADMIN, "password": PASSWORD, "platform": "Web"})
    if code != 200:
        sys.exit(f"Đăng nhập thất bại ({code}): đã chạy seed demo chưa?")
    token = body["data"]["accessToken"]
    _, ws, _ = http("GET", "/me/workspaces", token)
    wid = next(w["_id"] for w in ws["data"] if w["name"] == WORKSPACE)
    sub = json.loads(base64.urlsafe_b64decode(token.split(".")[1] + "=="))["sub"]
    return token, wid, sub


def queue(name):
    code, body, _ = http("GET", f"{RABBIT}/queues/%2F/{name}", auth=RABBIT_AUTH, timeout=10)
    if code != 200:
        return {"messages": None, "unacked": None}
    return {"messages": body.get("messages", 0), "unacked": body.get("messages_unacknowledged", 0)}


def publish(routing_key, envelope):
    body = {
        "properties": {"delivery_mode": 2, "content_type": "application/json"},
        "routing_key": routing_key,
        "payload": json.dumps(envelope),
        "payload_encoding": "string",
    }
    code, res, _ = http("POST", f"{RABBIT}/exchanges/%2F/meetingmind/publish", body=body, auth=RABBIT_AUTH, timeout=10)
    if code != 200 or not res.get("routed"):
        sys.exit(f"Không gửi được tin vào RabbitMQ ({code}): {res}")


def stub_count():
    _, body, _ = http("GET", f"{STUB}/stats", timeout=5)
    return (body or {}).get("sendMessage", 0)


def save(name, data):
    os.makedirs(OUT, exist_ok=True)
    path = os.path.join(OUT, f"{name}.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    print(f"→ {os.path.relpath(path)}")


# ------------------------------------------------------------------ kịch bản A
def scenario_a(label, n):
    token, wid, _ = login()
    code, _, ms = http("GET", f"/workflow/knowledge/sources?workspaceId={wid}", token)
    print(f"Trước khi pause: {code} trong {ms} ms")
    compose("pause", "ai-service")
    rows = []
    started = time.perf_counter()
    try:
        for i in range(1, n + 1):
            code, body, ms = http("GET", f"/workflow/knowledge/sources?workspaceId={wid}", token, timeout=300)
            rows.append({"i": i, "status": code, "ms": ms, "code": (body or {}).get("code")})
            print(f"  #{i:02d} {code} {ms:>6} ms {rows[-1]['code'] or ''}")
    finally:
        compose("unpause", "ai-service")
    total = round((time.perf_counter() - started) * 1000)
    _, health, _ = http("GET", "/health")
    time.sleep(1)
    times = sorted(r["ms"] for r in rows)
    summary = {
        "scenario": "A - ai-service treo",
        "label": label,
        "requests": n,
        "total_ms": total,
        "avg_ms": round(sum(times) / n),
        "p50_ms": times[n // 2],
        "max_ms": times[-1],
        "fast_fail_under_100ms": sum(1 for t in times if t < 100),
        "status_counts": {str(s): sum(1 for r in rows if r["status"] == s) for s in sorted({r["status"] for r in rows})},
        "rows": rows,
        "gateway_health_after": health,
    }
    print(json.dumps({k: v for k, v in summary.items() if k not in ("rows", "gateway_health_after")}, ensure_ascii=False))
    save(f"A-{label}", summary)


# ------------------------------------------------------------------ kịch bản B
def pending_tasks(token, wid):
    _, meetings, _ = http("GET", f"/me/meetings?workspaceId={wid}", token)
    meeting = next(m for m in meetings["data"] if m["title"] == REVIEW_MEETING)
    _, content, _ = http("GET", f"/workflow/meetings/{meeting['_id']}/content", token)
    items = content["data"].get("reviewItems") or []
    return meeting["_id"], [i for i in items if i.get("type") == "action_item" and i.get("status") == "pending"]


def scenario_b(label):
    token, wid, sub = login()
    meeting_id, items = pending_tasks(token, wid)
    if not items:
        sys.exit("Không còn đề xuất công việc đang chờ: chạy lại seed demo.")
    sent_before = stub_count()
    deadline = (dt.date.today() + dt.timedelta(days=7)).isoformat()
    print(f"{len(items)} đề xuất chờ duyệt; Telegram giả đã nhận {sent_before} tin")

    compose("stop", "integration-service")
    stopped_at = time.perf_counter()
    approvals = []
    for item in items:
        code, body, ms = http(
            "POST", f"/workflow/review-items/{item['_id']}/approve", token,
            body={"assigneeId": item.get("assigneeId") or sub, "deadline": deadline},
        )
        approvals.append({"reviewItemId": item["_id"], "status": code, "ms": ms, "code": (body or {}).get("code")})
        print(f"  duyệt {item['_id']}: {code} trong {ms} ms")
    time.sleep(5)
    while_down = queue(TASK_QUEUE)
    print(f"Integration đang dừng: hàng đợi có {while_down['messages']} tin chờ")

    compose("start", "integration-service")
    started = time.perf_counter()
    drained_ms, jobs = None, []
    for _ in range(180):
        time.sleep(1)
        q = queue(TASK_QUEUE)
        code, body, _ = http("GET", f"/integration/sync-jobs?workspaceId={wid}&limit=50", token, timeout=5)
        if code == 200:
            jobs = body["data"]
        if q["messages"] == 0 and q["unacked"] == 0 and code == 200 and stub_count() >= sent_before + len(items):
            drained_ms = round((time.perf_counter() - started) * 1000)
            break
    sent_after = stub_count()

    # Giao lặp: gửi lại đúng tin của job đầu tiên (cùng eventId) → không được gửi Telegram lần nữa.
    dup = None
    mine = [j for j in jobs if j.get("provider") == "telegram"]
    if mine:
        job = mine[0]
        code, detail, _ = http("GET", f"/integration/sync-jobs/{job['_id']}", token)
        dup = {"jobId": job["_id"], "before": stub_count()}
        envelope = {
            "eventId": f"dup-{job['_id']}",
            "eventType": "task.sync.requested",
            "eventVersion": 1,
            "occurredAt": dt.datetime.now(dt.timezone.utc).replace(tzinfo=None).isoformat() + "Z",
            "workspaceId": wid,
            "correlationId": meeting_id,
            "payload": {
                "actionItemId": job["actionItemId"],
                "meetingId": meeting_id,
                "idempotencyKey": f"{job['actionItemId']}:push",
                "task": {"title": job.get("title") or "dup", "priority": "medium", "meetingTitle": REVIEW_MEETING},
            },
        }
        publish("task.sync.requested", envelope)
        time.sleep(6)
        dup["after"] = stub_count()
        dup["extra_messages_sent"] = dup["after"] - dup["before"]

    summary = {
        "scenario": "B - integration-service dừng khi duyệt công việc",
        "label": label,
        "approvals": approvals,
        "approvals_ok": sum(1 for a in approvals if a["status"] == 200),
        "queue_while_down": while_down,
        "downtime_s": round(started - stopped_at, 1),
        "drain_ms_after_restart": drained_ms,
        "telegram_sent_before": sent_before,
        "telegram_sent_after": sent_after,
        "telegram_new_messages": sent_after - sent_before,
        "sync_jobs": [{k: j.get(k) for k in ("status", "provider", "actionItemId", "retryCount", "error")} for j in jobs[:10]],
        "duplicate_delivery": dup,
    }
    print(json.dumps({k: v for k, v in summary.items() if k not in ("approvals", "sync_jobs")}, ensure_ascii=False))
    save(f"B-{label}", summary)


# ------------------------------------------------------------------ kịch bản C
def envelope_for(wid, title, key):
    return {
        "eventId": str(uuid.uuid4()),
        "eventType": "task.sync.requested",
        "eventVersion": 1,
        "occurredAt": dt.datetime.now(dt.timezone.utc).replace(tzinfo=None).isoformat() + "Z",
        "workspaceId": wid,
        "correlationId": str(uuid.uuid4()),
        "payload": {
            "actionItemId": str(uuid.uuid4()).replace("-", "")[:24],
            "meetingId": "fault-test",
            "idempotencyKey": key,
            "task": {"title": title, "priority": "medium", "meetingTitle": "Thử nghiệm lỗi"},
        },
    }


def logs_since(since, pattern):
    out = subprocess.run(
        ["docker", "compose", "logs", "--no-log-prefix", "--since", since, "integration-service"],
        capture_output=True, text=True,
    ).stdout
    return sum(1 for line in out.splitlines() if pattern in line)


def scenario_c(label, window):
    _, wid, _ = login()
    dlq = f"{TASK_QUEUE}.dlq"
    since = dt.datetime.now(dt.timezone.utc).replace(tzinfo=None).strftime("%Y-%m-%dT%H:%M:%SZ")
    sent0 = stub_count()
    # idempotencyKey dài hơn cột varchar(255) của sync_jobs: lần nào xử lý cũng lỗi ghi DB.
    poison = envelope_for(wid, "Tin độc", "poison:" + "x" * 300)
    good = envelope_for(wid, "Tin tốt gửi ngay sau tin độc", f"fault-good:{uuid.uuid4()}")
    publish("task.sync.requested", poison)
    t0 = time.perf_counter()
    publish("task.sync.requested", good)
    good_ms, samples, dead_at = None, [], None
    while time.perf_counter() - t0 < window:
        time.sleep(1)
        el = round(time.perf_counter() - t0, 1)
        if good_ms is None and stub_count() > sent0:
            good_ms = round((time.perf_counter() - t0) * 1000)
        q, d = queue(TASK_QUEUE), queue(dlq)
        samples.append({"t": el, "queue": q, "dlq": d["messages"]})
        if dead_at is None and (d["messages"] or 0) > 0:
            dead_at = el
    attempts = logs_since(since, poison["payload"]["actionItemId"])
    summary = {
        "scenario": "C - tin độc trong hàng đợi",
        "label": label,
        "window_s": window,
        "poison_processing_attempts_logged": attempts,
        "moved_to_dlq_after_s": dead_at,
        "dlq_messages_end": samples[-1]["dlq"] if samples else None,
        "queue_end": samples[-1]["queue"] if samples else None,
        "good_message_delivered_ms": good_ms,
        "samples": samples,
    }
    print(json.dumps({k: v for k, v in summary.items() if k != "samples"}, ensure_ascii=False))
    save(f"C-{label}", summary)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("scenario", choices=["a", "b", "c"])
    p.add_argument("--label", default="after")
    p.add_argument("-n", type=int, default=20, help="số yêu cầu (kịch bản a)")
    p.add_argument("--window", type=int, default=60, help="số giây quan sát (kịch bản c)")
    a = p.parse_args()
    {"a": lambda: scenario_a(a.label, a.n), "b": lambda: scenario_b(a.label), "c": lambda: scenario_c(a.label, a.window)}[a.scenario]()


if __name__ == "__main__":
    main()
