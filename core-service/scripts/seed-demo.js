#!/usr/bin/env node
/**
 * Dữ liệu mẫu (demo) cho MeetingMind — chỉ ghi vào schema của core-service.
 *
 *   SEED_DEMO=1 npm run seed:demo
 *   docker compose exec -e SEED_DEMO=1 core-service node scripts/seed-demo.js
 *
 * Tạo một workspace demo cố định ("MeetingMind Demo"), 5 tài khoản demo (mỗi vai
 * trò một tài khoản, email @demo.meetingmind.vn), 2 dự án, 7 cuộc họp đủ các giai
 * đoạn (sắp tới, đang xử lý, nháp, chờ duyệt, đã duyệt) kèm transcript, biên bản,
 * đề xuất AI, task, quyết định, ghi chú và cảnh báo rủi ro.
 *
 * Chạy lại bao nhiêu lần cũng được: mọi dòng có `workspaceId` của workspace demo
 * bị xoá rồi tạo lại (đưa workspace demo về trạng thái ban đầu); tài khoản demo
 * được cập nhật theo email (đặt lại mật khẩu demo). Không đụng dữ liệu của
 * workspace khác.
 *
 * Bảng phải có sẵn: khởi động core-service với SQL_SYNCHRONIZE=1 trước (docker
 * compose đã bật sẵn). Script chỉ dùng `pg` và `bcryptjs` (dependency sẵn có) nên
 * chạy được trong image production, không cần ts-node.
 */
"use strict";

try {
    // Chạy ngoài Docker: đọc core-service/.env như ứng dụng (ConfigModule) đọc.
    require("dotenv").config({ path: require("path").resolve(__dirname, "..", ".env"), quiet: true });
} catch {
    /* dotenv không bắt buộc */
}

const { Client } = require("pg");
const { hash } = require("bcryptjs");

if (process.env.SEED_DEMO !== "1") {
    console.error(
        "[seed-demo] Từ chối chạy: đặt SEED_DEMO=1 để xác nhận ghi dữ liệu demo.\n" +
            "  Ví dụ: SEED_DEMO=1 npm run seed:demo",
    );
    process.exit(1);
}

const SCHEMA = process.env.SQL_SCHEMA || "core";
if (!/^[a-z_][a-z0-9_]*$/i.test(SCHEMA)) {
    console.error(`[seed-demo] SQL_SCHEMA không hợp lệ.`);
    process.exit(1);
}

/** Mật khẩu chung của mọi tài khoản demo (đổi được bằng SEED_DEMO_PASSWORD). */
const DEMO_PASSWORD = process.env.SEED_DEMO_PASSWORD || "Demo@2026";
/** Cùng số vòng bcrypt với createUserPassword (src/common/constant/constant.ts). */
const BCRYPT_ROUNDS = 10;
const DEMO_SLUG = "meetingmind-demo";

/* ------------------------------------------------------------------ id */

// Id cố định dạng 24 ký tự hex như ObjectId của ứng dụng: "de00" + mã loại + số thứ tự.
const KIND = {
    workspace: 1, user: 2, project: 3, projectMember: 4, workspaceMember: 5, meeting: 6,
    participant: 7, agenda: 8, transcript: 9, segment: 10, alias: 11, minutes: 12,
    minutesVersion: 13, batch: 14, reviewItem: 15, task: 16, decision: 17, note: 18,
    risk: 19, job: 20, activity: 21, dependency: 22, taskCitation: 23, decisionCitation: 24,
    setting: 25,
};
const counters = {};
const id = (kind, n) => {
    const code = KIND[kind];
    const seq = n ?? (counters[kind] = (counters[kind] ?? 0) + 1);
    return "de00" + code.toString(16).padStart(2, "0") + seq.toString(16).padStart(18, "0");
};
const WORKSPACE_ID = id("workspace", 1);

/* ---------------------------------------------------------------- time */

const NOW = new Date();
/** Ngày hôm nay theo giờ Việt Nam, YYYY-MM-DD (cùng cách risk-rules.ts tính). */
const vnDay = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date(d));
const TODAY = vnDay(NOW);
/** Mốc giờ Việt Nam cách hôm nay `days` ngày. */
const at = (days, hh = 9, mm = 0) => {
    const base = new Date(`${TODAY}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00+07:00`);
    return new Date(base.getTime() + days * 864e5);
};
const day = (days) => vnDay(at(days, 12));
const addMin = (d, min) => new Date(d.getTime() + min * 60e3);

/* ---------------------------------------------------------------- data */

const USERS = {
    admin: { email: "admin@demo.meetingmind.vn", fullname: "Nguyễn Minh Quân", first: "Quân", last: "Nguyễn Minh", wsRole: "OWNER" },
    pm: { email: "pm@demo.meetingmind.vn", fullname: "Trần Thu Hà", first: "Hà", last: "Trần Thu", wsRole: "MEMBER" },
    member: { email: "member@demo.meetingmind.vn", fullname: "Lê Hoàng Nam", first: "Nam", last: "Lê Hoàng", wsRole: "MEMBER" },
    member2: { email: "member2@demo.meetingmind.vn", fullname: "Phạm Thảo Vy", first: "Vy", last: "Phạm Thảo", wsRole: "MEMBER" },
    viewer: { email: "viewer@demo.meetingmind.vn", fullname: "Võ Thanh Tùng", first: "Tùng", last: "Võ Thanh", wsRole: "VIEWER" },
};

const PROJECTS = {
    shop: {
        name: "Website bán hàng ShopNow",
        description: "Website thương mại điện tử cho khách hàng ShopNow: giỏ hàng, thanh toán online, quản trị đơn hàng.",
        members: [["pm", "PM", "BA"], ["member", "MEMBER", "BACKEND"], ["member2", "MEMBER", "FRONTEND"], ["viewer", "VIEWER", "CLIENT"]],
    },
    crm: {
        name: "Hệ thống CRM nội bộ",
        description: "CRM quản lý khách hàng, cơ hội bán hàng và chăm sóc sau bán cho phòng Kinh doanh.",
        members: [["pm", "PM", "BA"], ["member", "MEMBER", "BACKEND"], ["member2", "MEMBER", "FRONTEND"]],
    },
};

/**
 * Mỗi cuộc họp: giai đoạn hiển thị suy ra từ dữ liệu như me.service.ts derivePhase.
 * `recorder` là thư ký (participant role secretary) và là người ghi transcript.
 */
const MEETINGS = [
    {
        key: "m1", project: "shop", phase: "scheduled",
        title: "Sprint Planning – Sprint 9",
        description: "Chốt phạm vi Sprint 9: hoàn thiện thanh toán và test E2E.",
        sourceType: "meeting_link", platform: "google_meet", meetingUrl: "https://meet.google.com/aaa-bbbb-ccc",
        start: at(2, 9, 0), minutes: 60, createdBy: "pm",
        participants: [["pm", "host"], ["member2", "secretary"], ["member", "participant"], ["viewer", "participant"]],
        agenda: [["Rà soát task còn dở của Sprint 8", 15], ["Ước lượng task thanh toán trả góp", 30], ["Chốt mục tiêu Sprint 9", 15]],
    },
    {
        key: "m2", project: "crm", phase: "scheduled",
        title: "Demo CRM giai đoạn 1 với phòng Kinh doanh",
        description: "Trình diễn màn hình danh sách khách hàng và luồng tạo cơ hội bán hàng.",
        sourceType: "in_person", start: at(5, 14, 0), minutes: 90, createdBy: "pm",
        participants: [["pm", "host"], ["member", "secretary"], ["member2", "presenter"]],
        agenda: [["Demo danh sách khách hàng", 30], ["Thu thập góp ý của phòng Kinh doanh", 45]],
    },
    {
        key: "m3", project: "crm", phase: "processing",
        title: "Họp kỹ thuật: tích hợp email marketing",
        description: "Bàn phương án gửi email hàng loạt từ CRM.",
        sourceType: "in_person", start: at(-1, 15, 0), minutes: 60, createdBy: "pm",
        participants: [["pm", "host"], ["member", "participant"]],
    },
    {
        key: "m4", project: "shop", phase: "pending_review",
        title: "Review thiết kế trang thanh toán",
        description: "Xem lại thiết kế các bước thanh toán trước khi code.",
        sourceType: "meeting_link", platform: "google_meet", meetingUrl: "https://meet.google.com/ddd-eeee-fff",
        start: at(-2, 10, 0), minutes: 60, createdBy: "pm", recorder: "member2",
        participants: [["pm", "host"], ["member2", "secretary"], ["member", "participant"]],
        transcript: [
            ["pm", "Hôm nay mình review thiết kế trang thanh toán. Vy trình bày giúp chị nhé."],
            ["member2", "Dạ, luồng mới có ba bước: giỏ hàng, địa chỉ giao hàng và phương thức thanh toán."],
            ["member", "Bước thanh toán đang tải khá chậm, khoảng bốn giây trên mạng 4G."],
            ["pm", "Nam tối ưu giúp chị xuống dưới hai giây, cố gắng trong sprint này nhé."],
            ["member2", "Khi thẻ bị ngân hàng từ chối thì hiện chưa có thông báo lỗi rõ ràng."],
            ["pm", "Vy bổ sung thông báo lỗi khi thẻ bị từ chối, hạn thứ Sáu này."],
            ["member", "Em đề xuất hiển thị phí vận chuyển ngay từ giỏ hàng, trước bước nhập địa chỉ."],
            ["pm", "Đồng ý, mình chốt hiển thị phí vận chuyển ước tính trước. Còn trả góp thì phải hỏi lại khách hàng."],
        ],
        minutesStatus: "pending_approval",
        summary:
            "Review luồng thanh toán ba bước (giỏ hàng → địa chỉ → thanh toán). Trang thanh toán còn chậm (~4 giây trên 4G) " +
            "và thiếu thông báo khi thẻ bị từ chối. Thống nhất hiển thị phí vận chuyển ước tính ngay từ giỏ hàng.",
        openIssues: ["Giai đoạn 1 có hỗ trợ thanh toán trả góp không?"],
        batch: "pending",
        proposals: [
            { type: "action_item", seq: 5, title: "Bổ sung thông báo lỗi khi thẻ bị từ chối", assignee: "member2", hint: "Vy", raw: "thứ Sáu này", deadline: 3, priority: "high", confidence: 0.92 },
            { type: "action_item", seq: 3, title: "Tối ưu thời gian tải trang thanh toán dưới 2 giây", assignee: "member", hint: "Nam", raw: "trong sprint này", priority: "medium", confidence: 0.81 },
            { type: "decision", seq: 7, title: "Hiển thị phí vận chuyển ước tính ngay từ giỏ hàng" },
            { type: "open_issue", title: "Giai đoạn 1 có hỗ trợ thanh toán trả góp không?" },
        ],
    },
    {
        key: "m5", project: "crm", phase: "draft",
        title: "Họp nội bộ: phân quyền theo phòng ban",
        description: "Thống nhất cách phân quyền dữ liệu khách hàng giữa các phòng.",
        sourceType: "meeting_link", platform: "google_meet", meetingUrl: "https://meet.google.com/ggg-hhhh-iii",
        start: at(-3, 16, 0), minutes: 45, createdBy: "pm", recorder: "pm",
        participants: [["pm", "secretary"], ["member", "participant"], ["member2", "participant"]],
        transcript: [
            ["pm", "Chủ đề hôm nay là phân quyền dữ liệu khách hàng theo phòng ban."],
            ["member", "Em đề xuất phân quyền theo vai trò, không gán quyền cho từng người."],
            ["member2", "Giao diện sẽ cần ẩn các khách hàng không thuộc phòng của người dùng."],
            ["pm", "Đồng ý dùng vai trò. Nam viết đặc tả ma trận phân quyền, hạn thứ Hai tuần sau nhé."],
            ["member", "Vâng, em sẽ gửi bản nháp để mọi người góp ý."],
        ],
        minutesStatus: "draft",
        summary: "Thống nhất phân quyền dữ liệu khách hàng theo vai trò của phòng ban; giao diện ẩn khách hàng ngoài phòng.",
        openIssues: ["Trưởng phòng có được xem khách hàng của phòng khác không?"],
        batch: "pending",
        proposals: [
            { type: "action_item", seq: 4, title: "Viết đặc tả ma trận phân quyền theo phòng ban", assignee: "member", hint: "Nam", raw: "thứ Hai tuần sau", deadline: 4, priority: "medium", confidence: 0.88 },
            { type: "decision", seq: 4, title: "Phân quyền theo vai trò phòng ban, không gán từng người" },
        ],
    },
    {
        key: "m6", project: "shop", phase: "completed",
        title: "Sprint Review – Sprint 8",
        description: "Tổng kết Sprint 8 cùng khách hàng ShopNow.",
        sourceType: "meeting_link", platform: "google_meet", meetingUrl: "https://meet.google.com/jjj-kkkk-lll",
        start: at(-9, 14, 0), minutes: 60, createdBy: "pm", recorder: "member", approver: "pm",
        participants: [["pm", "host"], ["member", "secretary"], ["member2", "participant"], ["viewer", "participant"]],
        transcript: [
            ["pm", "Chào anh Tùng, hôm nay team tổng kết Sprint 8 của website ShopNow."],
            ["member2", "Giỏ hàng đã xong, còn lỗi hiển thị trên Safari em đang xử lý."],
            ["viewer", "Bên anh muốn dùng VNPay làm cổng thanh toán chính, MoMo để giai đoạn sau."],
            ["pm", "Vậy mình chốt VNPay. Nam hoàn thiện tích hợp VNPay trước thứ Năm tuần sau nhé."],
            ["member", "Em nhận. Em cũng sẽ cập nhật tài liệu API cho đội mobile trong tuần này."],
            ["pm", "Vy sửa lỗi Safari và viết test E2E cho luồng đặt hàng sau khi VNPay xong."],
            ["viewer", "Bản 1.2 phát hành thứ Sáu tuần sau được không?"],
            ["pm", "Được anh, team chốt phát hành bản 1.2 vào thứ Sáu tuần sau. Nhà cung cấp SMS OTP thì mình chưa chốt."],
        ],
        minutesStatus: "approved",
        summary:
            "Sprint 8 hoàn thành giỏ hàng; còn lỗi hiển thị trên Safari. Khách hàng chọn VNPay làm cổng thanh toán chính " +
            "(MoMo để giai đoạn 2). Thống nhất phát hành bản 1.2 vào thứ Sáu tuần sau.",
        openIssues: ["Chưa chốt nhà cung cấp SMS OTP"],
        batch: "completed",
        proposals: [
            { type: "action_item", seq: 4, task: "a1", title: "Hoàn thiện tích hợp cổng thanh toán VNPay", assignee: "member", hint: "Nam", raw: "thứ Năm tuần sau", deadline: -4, priority: "high", status: "in_progress", confidence: 0.95 },
            { type: "action_item", seq: 6, task: "a2", title: "Sửa lỗi hiển thị giỏ hàng trên Safari", assignee: "member2", hint: "Vy", deadline: 4, priority: "medium", status: "todo", confidence: 0.9 },
            { type: "action_item", seq: 6, task: "a3", title: "Viết test E2E cho luồng đặt hàng", assignee: "member2", hint: "Vy", raw: "sau khi VNPay xong", deadline: -1, priority: "medium", status: "blocked", confidence: 0.84,
              description: "Chờ tích hợp VNPay xong mới chạy được luồng thanh toán thật." },
            { type: "action_item", seq: 5, task: "a4", title: "Cập nhật tài liệu API cho đội mobile", assignee: "member", hint: "Nam", raw: "trong tuần này", deadline: -6, priority: "low", status: "done", confidence: 0.87 },
            { type: "action_item", seq: 1, title: "Nâng cấp máy chủ production", hint: "", priority: "medium", confidence: 0.42, rejected: "Đã có task hạ tầng riêng, không phát sinh từ cuộc họp này." },
            { type: "decision", seq: 4, decision: "d1", title: "Chọn VNPay làm cổng thanh toán chính, MoMo để giai đoạn 2" },
            { type: "decision", seq: 8, decision: "d2", title: "Phát hành bản 1.2 vào thứ Sáu tuần sau" },
            { type: "open_issue", title: "Chưa chốt nhà cung cấp SMS OTP" },
        ],
    },
    {
        key: "m7", project: "crm", phase: "completed",
        title: "Kick-off dự án CRM",
        description: "Khởi động dự án, thống nhất công nghệ và mốc demo.",
        sourceType: "in_person", start: at(-21, 9, 30), minutes: 90, createdBy: "pm", recorder: "pm", approver: "pm",
        participants: [["pm", "secretary"], ["admin", "host"], ["member", "participant"], ["member2", "participant"]],
        transcript: [
            ["admin", "Dự án CRM nội bộ chính thức bắt đầu hôm nay, chị Hà làm PM."],
            ["pm", "Mục tiêu giai đoạn 1 là quản lý khách hàng và cơ hội bán hàng, demo sau bốn tuần."],
            ["member", "Em đề xuất backend dùng NestJS và PostgreSQL cho đồng bộ với các hệ thống hiện có."],
            ["admin", "Đồng ý, mình chốt NestJS và PostgreSQL."],
            ["pm", "Nam thiết kế lược đồ dữ liệu khách hàng trong tuần đầu. Vy dựng màn hình danh sách khách hàng."],
            ["member2", "Vâng, em làm sau khi có lược đồ dữ liệu."],
            ["pm", "Chị sẽ chuẩn bị dữ liệu mẫu cho buổi demo. Nam lo luôn phần phân quyền theo phòng ban."],
        ],
        minutesStatus: "approved",
        summary:
            "Khởi động dự án CRM nội bộ; giai đoạn 1 gồm quản lý khách hàng và cơ hội bán hàng, demo sau 4 tuần. " +
            "Chốt công nghệ backend NestJS + PostgreSQL và phân công công việc tuần đầu.",
        openIssues: ["Cần xác nhận số người dùng đồng thời dự kiến"],
        batch: "completed",
        proposals: [
            { type: "action_item", seq: 5, task: "a5", title: "Thiết kế lược đồ dữ liệu khách hàng", assignee: "member", hint: "Nam", raw: "trong tuần đầu", deadline: -14, priority: "high", status: "done", confidence: 0.93 },
            { type: "action_item", seq: 5, task: "a6", title: "Dựng màn hình danh sách khách hàng", assignee: "member2", hint: "Vy", deadline: 2, priority: "medium", status: "in_progress", confidence: 0.89 },
            { type: "action_item", seq: 7, task: "a7", title: "Chuẩn bị dữ liệu mẫu cho buổi demo", assignee: "pm", hint: "Hà", deadline: -2, priority: "medium", status: "todo", confidence: 0.86 },
            { type: "action_item", seq: 7, task: "a8", title: "Phân quyền dữ liệu theo phòng ban", assignee: "member", hint: "Nam", deadline: 6, priority: "medium", status: "blocked", confidence: 0.8,
              description: "Chờ phòng Kinh doanh xác nhận ma trận phân quyền." },
            { type: "decision", seq: 4, decision: "d3", title: "Backend CRM dùng NestJS + PostgreSQL" },
            { type: "decision", seq: 2, decision: "d4", title: "Demo giai đoạn 1 sau 4 tuần" },
            { type: "open_issue", title: "Cần xác nhận số người dùng đồng thời dự kiến" },
        ],
    },
];

/** Task tạo tay, không gắn cuộc họp. */
const MANUAL_TASKS = [
    { key: "a9", project: "shop", title: "Rà soát nội dung trang chủ với khách hàng", assignee: "pm", deadline: 7, priority: "low", status: "todo" },
    { key: "a10", project: "shop", title: "Gia hạn chứng chỉ SSL cho môi trường staging", assignee: "member", deadline: -10, priority: "urgent", status: "todo" },
];

/** a3 (test E2E) chờ a1 (VNPay). */
const DEPENDENCIES = [["a3", "a1", "Cần luồng thanh toán VNPay chạy được trên staging."]];

/** Cảnh báo đã được "bỏ qua" kèm lý do (giữ nguyên khi bộ quét rủi ro chạy lại). */
const ACKNOWLEDGED = { a10: "Đã liên hệ nhà cung cấp, chờ cấp lại chứng chỉ." };

const NOTES = [
    { meeting: "m6", author: "pm", type: "decision", visibility: "shared", at: 2, body: "Khách hàng đồng ý ưu tiên VNPay, MoMo để giai đoạn 2." },
    { meeting: "m6", author: "member", type: "info", visibility: "private", at: 4, body: "Hỏi lại anh Tùng hạn mức giao dịch trên môi trường thử nghiệm VNPay." },
    { meeting: "m4", author: "pm", type: "question", visibility: "shared", at: 6, body: "Có cần hiển thị logo ngân hàng ở bước chọn phương thức thanh toán không?" },
    { meeting: "m7", author: "admin", type: "idea", visibility: "shared", at: 3, body: "Cân nhắc đồng bộ danh bạ khách hàng từ Google Contacts ở giai đoạn 2." },
    { meeting: "m1", author: "pm", type: "info", visibility: "private", body: "Chuẩn bị số liệu velocity 3 sprint gần nhất trước buổi planning." },
];

/* ------------------------------------------------------------- helpers */

const q = (name) => `"${name.replace(/"/g, '""')}"`;
const T = (table) => `${q(SCHEMA)}.${q(table)}`;
const isPlainJson = (v) => v !== null && typeof v === "object" && !(v instanceof Date);

/** Bảng đã ghi trong lần chạy này → số dòng. */
const written = {};

async function insert(db, table, row) {
    const data = { createdAt: NOW, updatedAt: NOW, ...row };
    const cols = Object.keys(data).filter((k) => data[k] !== undefined);
    const values = cols.map((k) => (isPlainJson(data[k]) ? JSON.stringify(data[k]) : data[k]));
    await db.query(
        `INSERT INTO ${T(table)} (${cols.map(q).join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
        values,
    );
    written[table] = (written[table] ?? 0) + 1;
    return data;
}

const REQUIRED_TABLES = [
    "User", "workspaces", "workspace_members", "workspace_settings", "projects", "project_members", "meetings",
    "meeting_participants", "agenda_items", "transcript_versions", "transcript_segments", "speaker_aliases",
    "meeting_minutes", "minutes_versions", "review_batches", "review_items", "action_items", "action_item_citations",
    "decisions", "decision_citations", "task_dependencies", "notes", "risk_flags", "processing_jobs", "activity_logs",
];

/* ---------------------------------------------------------------- main */

async function main() {
    const db = new Client({
        host: process.env.SQL_HOST || "localhost",
        port: Number(process.env.SQL_PORT || 5432),
        user: process.env.SQL_USER,
        password: process.env.SQL_PASSWORD,
        database: process.env.SQL_DB,
    });
    await db.connect();
    try {
        const { rows: present } = await db.query(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = $1",
            [SCHEMA],
        );
        const have = new Set(present.map((r) => r.table_name));
        const missing = REQUIRED_TABLES.filter((t) => !have.has(t));
        if (missing.length) {
            throw new Error(
                `Schema "${SCHEMA}" thiếu bảng: ${missing.join(", ")}. ` +
                    "Khởi động core-service với SQL_SYNCHRONIZE=1 một lần để tạo bảng rồi chạy lại.",
            );
        }

        const passwordHash = await hash(DEMO_PASSWORD, BCRYPT_ROUNDS);
        await db.query("BEGIN");

        // 1. Xoá dữ liệu cũ của workspace demo (và chỉ của nó) ở mọi bảng có workspaceId.
        const { rows: scoped } = await db.query(
            `SELECT table_name FROM information_schema.columns
             WHERE table_schema = $1 AND column_name = 'workspaceId'`,
            [SCHEMA],
        );
        let removed = 0;
        for (const { table_name } of scoped) {
            const res = await db.query(`DELETE FROM ${T(table_name)} WHERE "workspaceId" = $1`, [WORKSPACE_ID]);
            removed += res.rowCount;
        }

        // 2. Tài khoản demo: tạo mới hoặc cập nhật theo username (= email), giữ _id sẵn có.
        const uid = {};
        let n = 0;
        for (const [key, u] of Object.entries(USERS)) {
            n += 1;
            const { rows } = await db.query(
                `INSERT INTO ${T("User")} ("_id", "username", "password", "email", "firstname", "lastname", "fullname",
                    "timezone", "language", "systemRole", "createdAt", "updatedAt")
                 VALUES ($1, $2, $3, $2, $4, $5, $6, 'Asia/Ho_Chi_Minh', 'vi', 'USER', $7, $7)
                 ON CONFLICT ("username") DO UPDATE SET
                    "password" = EXCLUDED."password", "email" = EXCLUDED."email",
                    "firstname" = EXCLUDED."firstname", "lastname" = EXCLUDED."lastname",
                    "fullname" = EXCLUDED."fullname", "updatedAt" = EXCLUDED."updatedAt"
                 RETURNING "_id"`,
                [id("user", n), u.email, passwordHash, u.first, u.last, u.fullname, NOW],
            );
            uid[key] = rows[0]._id;
            written.User = (written.User ?? 0) + 1;
        }

        // 3. Workspace demo (id cố định; slug trùng workspace khác thì dừng, không ghi đè).
        const { rows: slugOwner } = await db.query(
            `SELECT "_id" FROM ${T("workspaces")} WHERE "slug" = $1 AND "_id" <> $2`,
            [DEMO_SLUG, WORKSPACE_ID],
        );
        if (slugOwner.length) throw new Error(`Slug "${DEMO_SLUG}" đã thuộc workspace khác — dừng để không đụng dữ liệu thật.`);
        await db.query(
            `INSERT INTO ${T("workspaces")} ("_id", "name", "slug", "ownerId", "plan", "timezone", "createdAt", "updatedAt")
             VALUES ($1, 'MeetingMind Demo', $2, $3, 'pro', 'Asia/Ho_Chi_Minh', $4, $4)
             ON CONFLICT ("_id") DO UPDATE SET "name" = EXCLUDED."name", "slug" = EXCLUDED."slug",
                "ownerId" = EXCLUDED."ownerId", "plan" = EXCLUDED."plan", "timezone" = EXCLUDED."timezone",
                "deletedAt" = NULL, "updatedAt" = EXCLUDED."updatedAt"`,
            [WORKSPACE_ID, DEMO_SLUG, uid.admin, NOW],
        );
        written.workspaces = 1;
        const W = WORKSPACE_ID;

        await insert(db, "workspace_settings", {
            _id: id("setting"), workspaceId: W, audioRetentionDays: 90, transcriptRetentionDays: 365,
            autoJoinEnabled: false, autoSyncEnabled: false,
        });
        for (const [key, u] of Object.entries(USERS)) {
            await insert(db, "workspace_members", {
                _id: id("workspaceMember"), workspaceId: W, userId: uid[key], role: u.wsRole, status: "active",
                joinedAt: at(-30), createdAt: at(-30),
            });
        }

        // 4. Dự án và thành viên.
        const pid = {};
        for (const [key, p] of Object.entries(PROJECTS)) {
            pid[key] = id("project");
            await insert(db, "projects", {
                _id: pid[key], workspaceId: W, name: p.name, description: p.description, status: "active",
                createdById: uid.admin, createdAt: at(-30),
            });
            for (const [user, role, discipline] of p.members) {
                await insert(db, "project_members", {
                    _id: id("projectMember"), workspaceId: W, projectId: pid[key], userId: uid[user], role, discipline,
                    createdAt: at(-30),
                });
            }
        }

        // 5. Cuộc họp và mọi thứ sinh ra từ nó.
        const taskId = {};
        const decisionId = {};
        const mid = {};
        const mustCite = []; // [kind, ownerId, segment]
        for (const m of MEETINGS) {
            const meetingId = (mid[m.key] = id("meeting"));
            const end = addMin(m.start, m.minutes);
            const ended = m.phase !== "scheduled";
            await insert(db, "meetings", {
                _id: meetingId, workspaceId: W, projectId: pid[m.project], title: m.title, description: m.description,
                sourceType: m.sourceType, meetingUrl: m.meetingUrl, platform: m.platform, language: "vi",
                accessScope: "project", status: ended ? "ended" : "scheduled",
                scheduledStartAt: m.start, scheduledEndAt: end,
                actualStartAt: ended ? m.start : undefined, actualEndAt: ended ? end : undefined,
                processingStatus: m.phase === "processing" ? "transcribing" : ended ? "done" : undefined,
                createdById: uid[m.createdBy], createdAt: addMin(m.start, -3 * 24 * 60),
            });
            for (const [user, role] of m.participants) {
                await insert(db, "meeting_participants", {
                    _id: id("participant"), workspaceId: W, meetingId, userId: uid[user],
                    displayName: USERS[user].fullname, email: USERS[user].email, role,
                });
            }
            for (const [i, [title, plannedMinutes]] of (m.agenda ?? []).entries()) {
                await insert(db, "agenda_items", {
                    _id: id("agenda"), workspaceId: W, meetingId, title, sequence: i + 1, plannedMinutes,
                });
            }

            if (m.phase === "processing") {
                await insert(db, "processing_jobs", {
                    _id: id("job"), workspaceId: W, meetingId, type: "transcribe", status: "running",
                    idempotencyKey: `demo-seed:${meetingId}:transcribe`,
                    payload: { recordedById: uid[m.createdBy], language: "vi" }, retryCount: 0,
                    startedAt: addMin(end, 5), heartbeatAt: NOW, createdAt: addMin(end, 5),
                });
            }
            if (!m.transcript) continue;

            // Transcript (một phiên bản STT) + nhãn người nói đã xác nhận.
            const recordedAt = addMin(end, 10);
            const transcriptId = id("transcript");
            await insert(db, "transcript_versions", {
                _id: transcriptId, workspaceId: W, meetingId, versionNo: 1, source: "stt",
                aiRunId: `demo-stt-${m.key}`, createdById: uid[m.recorder], recordedById: uid[m.recorder],
                isCurrent: true, createdAt: recordedAt,
            });
            const speakers = [...new Set(m.transcript.map(([s]) => s))];
            const labelOf = (s) => `SPEAKER_${String(speakers.indexOf(s)).padStart(2, "0")}`;
            for (const s of speakers) {
                await insert(db, "speaker_aliases", {
                    _id: id("alias"), workspaceId: W, meetingId, transcriptVersionId: transcriptId,
                    speakerLabel: labelOf(s), displayName: USERS[s].fullname, userId: uid[s],
                    confirmedById: uid[m.recorder], confirmedAt: recordedAt, createdAt: recordedAt,
                });
            }
            const segments = [];
            let cursor = 5_000;
            for (const [i, [speaker, text]] of m.transcript.entries()) {
                const duration = 4_000 + text.length * 70;
                const seg = {
                    _id: id("segment"), workspaceId: W, meetingId, transcriptVersionId: transcriptId,
                    speakerLabel: labelOf(speaker), speakerUserId: uid[speaker], identityStatus: "confirmed",
                    identityScore: 0.91, startMs: cursor, endMs: cursor + duration, text, rawText: text,
                    confidence: 0.94, language: "vi", isOverlapping: false, sequence: i + 1, createdAt: recordedAt,
                };
                await insert(db, "transcript_segments", seg);
                segments.push(seg);
                cursor += duration + 1_500;
            }
            const segAt = (seq) => segments[(seq ?? 1) - 1];

            // Biên bản: một phiên bản do AI soạn từ transcript trên.
            const approved = m.minutesStatus === "approved";
            const minutesId = id("minutes");
            const versionId = id("minutesVersion");
            const approvedAt = addMin(end, 24 * 60);
            await insert(db, "minutes_versions", {
                _id: versionId, workspaceId: W, meetingMinutesId: minutesId, versionNo: 1, summary: m.summary,
                openIssues: m.openIssues.map((title) => ({ title })), status: m.minutesStatus,
                sourceTranscriptVersionId: transcriptId, aiRunId: `demo-ai-${m.key}`, recordedById: uid[m.recorder],
                approvedById: approved ? uid[m.approver] : undefined, approvedAt: approved ? approvedAt : undefined,
                createdAt: addMin(recordedAt, 3),
            });
            await insert(db, "meeting_minutes", {
                _id: minutesId, workspaceId: W, meetingId, currentVersionId: versionId,
                approvedVersionId: approved ? versionId : undefined, createdAt: addMin(recordedAt, 3),
            });
            await insert(db, "processing_jobs", {
                _id: id("job"), workspaceId: W, meetingId, type: "summarize", status: "succeeded",
                idempotencyKey: `demo-seed:${meetingId}:summarize`, payload: { recordedById: uid[m.recorder] },
                result: { minutesVersionId: versionId, proposals: m.proposals.length }, retryCount: 0,
                startedAt: addMin(recordedAt, 1), finishedAt: addMin(recordedAt, 3), createdAt: addMin(recordedAt, 1),
            });

            // Đề xuất AI: batch "pending" chờ người duyệt; "completed" đã duyệt thành task/quyết định.
            const completed = m.batch === "completed";
            const batchId = id("batch");
            await insert(db, "review_batches", {
                _id: batchId, workspaceId: W, meetingId, status: m.batch, sourceTranscriptVersionId: transcriptId,
                aiRunId: `demo-ai-${m.key}`, reviewerId: completed ? uid[m.approver] : undefined,
                reviewedAt: completed ? approvedAt : undefined, createdAt: addMin(recordedAt, 3),
            });
            for (const p of m.proposals) {
                const seg = p.seq ? segAt(p.seq) : undefined;
                const original =
                    p.type === "action_item"
                        ? { title: p.title, description: p.description, assigneeHint: p.hint || undefined,
                            deadlineRawText: p.raw, priority: p.priority, confidence: p.confidence,
                            quote: seg?.text, transcriptSequence: p.seq }
                        : p.type === "decision"
                          ? { title: p.title, quote: seg?.text, transcriptSequence: p.seq }
                          : { title: p.title };
                const payload = { ...original };
                if (p.assignee) payload.assigneeId = uid[p.assignee];
                if (p.deadline !== undefined) payload.deadline = day(p.deadline);
                const itemId = id("reviewItem");
                const status = !completed ? "pending" : p.rejected ? "rejected" : "approved";
                const row = {
                    _id: itemId, workspaceId: W, reviewBatchId: batchId, type: p.type,
                    originalPayload: JSON.parse(JSON.stringify(original)), payload: JSON.parse(JSON.stringify(payload)),
                    status, createdAt: addMin(recordedAt, 3),
                };
                if (completed) Object.assign(row, { editedById: uid[m.approver], editedAt: approvedAt });
                if (p.rejected) row.rejectReason = p.rejected;

                if (completed && !p.rejected && p.task) {
                    const tId = (taskId[p.task] = id("task"));
                    row.actionItemId = tId;
                    await insert(db, "action_items", {
                        _id: tId, workspaceId: W, projectId: pid[m.project], meetingId, reviewItemId: itemId,
                        title: p.title, description: p.description, proposerId: uid[m.createdBy],
                        assigneeId: uid[p.assignee], approverId: uid[m.approver], deadline: at(p.deadline, 17),
                        deadlineRawText: p.raw, deadlineNeedsConfirm: false, priority: p.priority, status: p.status,
                        source: "ai", confidence: p.confidence, createdById: uid[m.approver],
                        createdAt: approvedAt, updatedAt: p.status === "todo" ? approvedAt : NOW,
                    });
                    mustCite.push(["task", tId, meetingId, seg]);
                }
                if (completed && p.decision) {
                    const dId = (decisionId[p.decision] = id("decision"));
                    row.decisionId = dId;
                    await insert(db, "decisions", {
                        _id: dId, workspaceId: W, meetingId, title: p.title, decidedById: uid[m.approver],
                        status: "agreed", source: "ai", reviewItemId: itemId, createdAt: approvedAt,
                    });
                    mustCite.push(["decision", dId, meetingId, seg]);
                }
                await insert(db, "review_items", row);
            }

            if (approved) {
                await insert(db, "activity_logs", {
                    _id: id("activity"), workspaceId: W, actorId: uid[m.approver], type: "minutes_approved",
                    target: `${m.title} · v1`, meetingId, projectId: pid[m.project], createdAt: approvedAt,
                });
                for (const p of m.proposals.filter((x) => x.task)) {
                    await insert(db, "activity_logs", {
                        _id: id("activity"), workspaceId: W, actorId: uid[m.approver], type: "task_approved",
                        target: `${p.title} · ${m.title}`, meetingId, projectId: pid[m.project], createdAt: approvedAt,
                    });
                }
            }
        }

        // Trích dẫn transcript cho task/quyết định đã duyệt.
        for (const [kind, ownerId, meetingId, seg] of mustCite) {
            if (!seg) continue;
            const base = {
                workspaceId: W, transcriptSegmentId: seg._id, transcriptVersionId: seg.transcriptVersionId,
                startMs: seg.startMs, endMs: seg.endMs, quote: seg.text,
            };
            if (kind === "task") {
                await insert(db, "action_item_citations", {
                    _id: id("taskCitation"), actionItemId: ownerId, meetingId, sourceType: "transcript", ...base,
                });
            } else {
                await insert(db, "decision_citations", { _id: id("decisionCitation"), decisionId: ownerId, ...base });
            }
        }

        // 6. Task tạo tay (không gắn cuộc họp).
        for (const t of MANUAL_TASKS) {
            taskId[t.key] = id("task");
            await insert(db, "action_items", {
                _id: taskId[t.key], workspaceId: W, projectId: pid[t.project], title: t.title,
                proposerId: uid.pm, assigneeId: uid[t.assignee], approverId: uid.pm, deadline: at(t.deadline, 17),
                deadlineNeedsConfirm: false, priority: t.priority, status: t.status, source: "manual",
                createdById: uid.pm, createdAt: at(-12),
            });
        }
        for (const [task, dependsOn, note] of DEPENDENCIES) {
            await insert(db, "task_dependencies", {
                _id: id("dependency"), workspaceId: W, actionItemId: taskId[task], dependsOnActionItemId: taskId[dependsOn], note,
            });
        }

        // 7. Ghi chú trong cuộc họp.
        for (const n of NOTES) {
            const meeting = MEETINGS.find((m) => m.key === n.meeting);
            await insert(db, "notes", {
                _id: id("note"), workspaceId: W, meetingId: mid[n.meeting], authorId: uid[n.author], type: n.type,
                visibility: n.visibility, sharedAt: n.visibility === "shared" ? addMin(meeting.start, 30) : undefined,
                body: n.body, recordingMs: n.at ? n.at * 60_000 : undefined,
                createdAt: n.at ? addMin(meeting.start, n.at) : addMin(meeting.start, -24 * 60),
            });
        }

        // 8. Cảnh báo rủi ro: cùng luật và dedupKey với risk-rules.ts để bộ quét (15 phút/lần)
        //    cập nhật đúng dòng thay vì đóng/mở lại.
        const allTasks = [
            ...MEETINGS.flatMap((m) => m.proposals?.filter((p) => p.task).map((p) => ({ ...p, key: p.task, project: m.project, meeting: m.key })) ?? []),
            ...MANUAL_TASKS,
        ];
        const daysLate = (deadlineDays) => {
            const due = day(deadlineDays);
            return { due, late: Math.round((Date.parse(`${TODAY}T00:00:00Z`) - Date.parse(`${due}T00:00:00Z`)) / 864e5) };
        };
        for (const t of allTasks) {
            if (t.status === "done") continue;
            const { due, late } = daysLate(t.deadline);
            if (late <= 0) continue;
            const ack = ACKNOWLEDGED[t.key];
            await insert(db, "risk_flags", {
                _id: id("risk"), workspaceId: W, projectId: pid[t.project], meetingId: t.meeting ? mid[t.meeting] : undefined,
                userId: uid[t.assignee], actionItemId: taskId[t.key], type: "overdue",
                severity: late > 7 ? "critical" : late > 3 ? "high" : "medium",
                title: `Task quá hạn ${late} ngày`,
                description: `"${t.title}" hạn ${due.split("-").reverse().join("/")}, chưa xong.`,
                ruleKey: "task.overdue",
                evidence: { deadline: due, daysLate: late, status: t.status, ...(ack ? { ackReason: ack, ackBy: uid.pm } : {}) },
                dedupKey: `overdue|${taskId[t.key]}`, status: ack ? "acknowledged" : "open", detectedAt: at(-late + 1, 0, 15),
            });
        }
        for (const [task, dependsOn] of DEPENDENCIES) {
            const t = allTasks.find((x) => x.key === task);
            const dep = allTasks.find((x) => x.key === dependsOn);
            await insert(db, "risk_flags", {
                _id: id("risk"), workspaceId: W, projectId: pid[t.project], meetingId: t.meeting ? mid[t.meeting] : undefined,
                userId: uid[t.assignee], actionItemId: taskId[task], type: "blocked_dependency", severity: "medium",
                title: "Phụ thuộc chưa xong", description: `Chờ: ${dep.title}`, ruleKey: "task.dependency_open",
                evidence: { dependsOn: taskId[dependsOn], dependsOnTitle: dep.title, dependsOnStatus: dep.status },
                dedupKey: `dependency|${taskId[task]}|${taskId[dependsOn]}`, status: "open", detectedAt: at(-3, 0, 15),
            });
        }

        await db.query("COMMIT");

        console.log(`[seed-demo] Xong. Schema "${SCHEMA}", workspace demo ${WORKSPACE_ID} (đã xoá ${removed} dòng cũ).`);
        console.table(written);
        console.log(`[seed-demo] Đăng nhập bằng một trong các email sau, mật khẩu chung "${DEMO_PASSWORD}":`);
        for (const [key, u] of Object.entries(USERS)) console.log(`  - ${u.email.padEnd(30)} ${key}`);
    } catch (err) {
        await db.query("ROLLBACK").catch(() => undefined);
        throw err;
    } finally {
        await db.end();
    }
}

main().catch((err) => {
    console.error(`[seed-demo] Lỗi, không ghi gì: ${err.message}`);
    process.exit(1);
});
