"""Phân tích cuộc họp bằng LLM qua API kiểu OpenAI (mặc định FPT AI Factory).

Chọn model bằng cách chấm thử trên một cuộc họp tiếng Việt có đáp án (đề xuất
khác quyết định, hạn bị đính chính, đổi người làm giữa chừng, chuyện ngoài lề,
câu tiếng Anh xen kẽ, người nói chỉ có nhãn tự động):

- DeepSeek-V4.1-Flash: đúng trọn 3/3 lần, tóm tắt đầy đủ, nhưng ~1 phút vì có
  bước suy luận. Phân tích chạy nền sau Whisper nên chờ thêm vậy không sao.
- GLM-5.2: nhanh gấp ~10 lần, thỉnh thoảng sót việc bị đổi người làm. Dùng làm
  dự phòng khi model chính lỗi hoặc hết thời gian.

Cả hai do FPT tự host. Các model "resell" (Azure, Google, Alibaba…) cần nạp
tiền riêng và gửi dữ liệu ra ngoài FPT.

Không dùng response_format=json_object: DeepSeek-V4.1-Flash khi bật chế độ
này trả nội dung rỗng (dồn hết vào phần suy luận). Prompt yêu cầu JSON và phía
này tự bóc, tự kiểm tra.

Gọi theo luồng (stream): gọi thường thì cổng dịch vụ trả 524 khi mô hình suy
luận quá lâu (gặp khi chạy thực nghiệm), luồng giữ kết nối sống bằng token suy luận.

AI_LLM=anthropic: gọi Claude (AI_ANTHROPIC_MODEL, mặc định claude-haiku-5-5, rẻ
nhất) qua SDK anthropic, key ở ANTHROPIC_API_KEY. DeepSeek-V4.1-Flash mất ~1 phút
mỗi lần phân tích; Claude Haiku ở effort thấp trả trong vài giây. Claude lỗi thì
thử AI_LLM_FALLBACK_MODEL của FPT nếu có AI_LLM_API_KEY.
"""

import asyncio
import json
import logging
import os
import re
import unicodedata
import uuid
from dataclasses import dataclass
from typing import Any

import httpx

from app.worker.analyzer import AnalysisResult

log = logging.getLogger("ai-worker")

PRIORITIES = ("high", "medium", "low")

LANGUAGE_NAMES = {
    "vi": "tiếng Việt",
    "en": "tiếng Anh",
    "ja": "tiếng Nhật",
    "ko": "tiếng Hàn",
    "zh": "tiếng Trung",
    "fr": "tiếng Pháp",
}

SYSTEM_PROMPT = """Bạn là thư ký cuộc họp. Đọc transcript và trích xuất biên bản dưới dạng JSON.

Transcript gồm các dòng "[số thứ tự] Người nói: lời nói". Tên người nói có thể là tên thật hoặc nhãn tự động như "Người nói 2". Transcript do máy nhận dạng giọng nói nên có thể sai chính tả vài chỗ.

Quy tắc:
- Viết summary, title, description bằng {language}, kể cả khi trong cuộc họp có câu nói bằng ngôn ngữ khác.
- Quyết định (decisions): chỉ những điều cả nhóm đã chốt. Một đề xuất chưa ai đồng ý ("hay là…", "em nghĩ…") KHÔNG phải quyết định.
- Vấn đề còn mở (openIssues): câu hỏi hoặc lựa chọn chưa có kết luận trong cuộc họp.
- Công việc (actionItems): việc cụ thể có người nhận làm hoặc được giao.
  - Đọc hết cả đoạn rồi mới suy ra công việc, KHÔNG lập công việc theo từng câu. Một công việc thường được nói qua nhiều câu liền nhau: câu này nêu người làm hoặc thời hạn, câu trước hay câu sau nói làm gì ("Phần của Nam thì cuối tuần này nhé." rồi "Làm lại trang đăng nhập cho khớp thiết kế mới."). Gộp các câu đó thành MỘT công việc: title là nội dung việc cụ thể, assigneeHint và deadlineRawText lấy từ các câu cùng đoạn. Câu chỉ nói thêm chi tiết của việc vừa giao không phải công việc mới.
  - Mỗi người một việc: nhiều người nhận việc, hoặc mỗi người một hạn khác nhau, thì tách thành từng công việc riêng. Câu chỉ nêu hạn của một người ("deadline của A là ngày 21") cũng là một công việc của người đó; title lấy theo việc được nói ở các câu ngay trước/sau về người đó, chỉ khi cả đoạn không nói việc gì mới để "Hoàn thành phần việc được giao".
  - assigneeHint: tên người thực hiện đúng như trong transcript. Nếu người nói chỉ có nhãn tự động nhưng được gọi tên ở chỗ khác thì dùng tên đó. Không rõ ai làm thì để null.
  - Người nói tự nhận việc ("tôi/mình/em/anh/chị sẽ…", "để tôi làm", "phần đó tôi lo") là công việc của chính người nói: assigneeHint là tên người nói của dòng đó, KỂ CẢ khi đó chỉ là nhãn tự động như "Người nói 2" (người dùng sẽ gán tên cho nhãn sau). Đừng đưa việc đã có người nhận vào openIssues chỉ vì người nói chưa có tên; openIssues chỉ dành cho việc thật sự chưa ai nhận hoặc chưa chốt.
  - deadlineRawText: nguyên văn cụm chỉ thời hạn trong transcript (ví dụ "thứ Sáu", "18/11"). Không có thì null. Không tự đoán ngày.
  - priority: "high" | "medium" | "low".
  - confidence: 0–1, mức chắc chắn đây là việc thật được giao.
- Nếu sau đó có người đính chính (đổi hạn, đổi người làm, huỷ việc) thì lấy thông tin cuối cùng.
- Bỏ qua chuyện ngoài lề không liên quan công việc.
- quote: trích NGUYÊN VĂN một đoạn ngắn trong đúng dòng có số thứ tự transcriptSequence làm bằng chứng. Công việc nói qua nhiều câu thì chọn câu nêu người làm hoặc thời hạn; description tóm đủ nội dung các câu.
- Không bịa thông tin không có trong transcript. Cuộc họp không có quyết định hay công việc nào thì để mảng rỗng.

Chỉ trả về một object JSON, không kèm giải thích:
{{
  "summary": "tóm tắt 3–5 câu",
  "decisions": [{{"title": "", "description": "", "quote": "", "transcriptSequence": 0}}],
  "openIssues": [""],
  "actionItems": [{{"title": "", "description": "", "assigneeHint": null, "deadlineRawText": null, "priority": "medium", "confidence": 0.8, "quote": "", "transcriptSequence": 0}}]
}}"""


@dataclass(frozen=True)
class Settings:
    base_url: str = "https://token-api.fpt.ai/v1"
    api_key: str = ""
    model: str = "DeepSeek-V4.1-Flash"
    # Để trống thì không thử model thứ hai.
    fallback_model: str = "GLM-5.2"
    # Model suy luận cần nhiều token cho phần nghĩ trước khi ra JSON.
    max_tokens: int = 32000
    timeout_s: float = 600.0
    temperature: float = 0.2
    # "openai": API kiểu OpenAI ở base_url (FPT); "anthropic": Claude.
    provider: str = "openai"
    anthropic_model: str = "claude-haiku-5-5"
    # low cho nhanh: trích việc từ transcript không cần suy luận sâu.
    anthropic_effort: str = "low"
    anthropic_max_tokens: int = 16000

    @classmethod
    def from_env(cls) -> "Settings":
        env = os.environ.get
        return cls(
            base_url=env("AI_LLM_BASE_URL", cls.base_url).rstrip("/"),
            api_key=env("AI_LLM_API_KEY", cls.api_key),
            model=env("AI_LLM_MODEL", cls.model),
            fallback_model=env("AI_LLM_FALLBACK_MODEL", cls.fallback_model),
            max_tokens=int(env("AI_LLM_MAX_TOKENS", str(cls.max_tokens))),
            timeout_s=float(env("AI_LLM_TIMEOUT_S", str(cls.timeout_s))),
            temperature=float(env("AI_LLM_TEMPERATURE", str(cls.temperature))),
            provider="anthropic" if env("AI_LLM", "").lower() == "anthropic" else "openai",
            anthropic_model=env("AI_ANTHROPIC_MODEL", cls.anthropic_model),
            anthropic_effort=env("AI_ANTHROPIC_EFFORT", cls.anthropic_effort),
            anthropic_max_tokens=int(env("AI_ANTHROPIC_MAX_TOKENS", str(cls.anthropic_max_tokens))),
        )


class LlmError(Exception):
    """Model không trả được kết quả dùng được."""


# ---------- Dựng prompt và đọc kết quả: hàm thuần, test được không cần mạng ----------


TEMPLATE_PROMPT = """

Dự án dùng mẫu biên bản gồm các mục theo thứ tự: {titles}.
Thêm vào object JSON trường "sections": mỗi mục một phần tử {{"title": "<tên mục đúng như trên>", "content": "<nội dung>"}}, đúng thứ tự trên. Nội dung viết bằng {language}, ngắn gọn (gạch đầu dòng bắt đầu bằng "- " nếu có nhiều ý), chỉ dựa vào transcript. Mục không có thông tin thì content là "Không có"."""


PEOPLE_PROMPT = """

Người tham dự cuộc họp và thành viên dự án: {people}.
Transcript hay ghi sai tên người (đảo thứ tự họ tên, sai dấu, "Mi"/"My"). assigneeHint ứng với một người trong danh sách trên thì ghi ĐÚNG tên trong danh sách; không ứng với ai thì giữ tên như transcript."""


def build_messages(
    segments: list[dict[str, Any]],
    language: str | None,
    template_sections: list[str] | None = None,
    people: list[str] | None = None,
) -> list[dict[str, str]]:
    name = LANGUAGE_NAMES.get((language or "vi").split("-")[0], "ngôn ngữ chính của cuộc họp")
    lines = [f"[{s['sequence']}] {s.get('speaker') or 'Không rõ'}: {s['text']}" for s in segments]
    system = SYSTEM_PROMPT.format(language=name)
    titles = [t.strip() for t in template_sections or [] if t and t.strip()]
    if titles:
        system += TEMPLATE_PROMPT.format(titles="; ".join(f"“{t}”" for t in titles), language=name)
    names = [n.strip() for n in people or [] if n and n.strip()]
    if names:
        system += PEOPLE_PROMPT.format(people="; ".join(names))
    return [
        {"role": "system", "content": system},
        {"role": "user", "content": "Transcript cuộc họp:\n\n" + "\n".join(lines)},
    ]


def parse_json(content: str | None) -> dict[str, Any]:
    """Bóc object JSON từ câu trả lời; model hay bọc trong ```json hoặc nói thêm."""
    if not content or not content.strip():
        raise LlmError("model trả nội dung rỗng")
    text = re.sub(r"^\s*```(?:json)?\s*|\s*```\s*$", "", content.strip())
    try:
        data = json.loads(text)
    except ValueError:
        start, end = text.find("{"), text.rfind("}")
        if start < 0 or end <= start:
            raise LlmError("không thấy JSON trong câu trả lời") from None
        try:
            data = json.loads(text[start : end + 1])
        except ValueError as err:
            raise LlmError(f"JSON hỏng: {err}") from None
    if not isinstance(data, dict):
        raise LlmError("JSON không phải object")
    return data


def _norm(text: str) -> str:
    return " ".join(unicodedata.normalize("NFC", text).lower().split())


def _text(value: Any) -> str | None:
    """Chuỗi đã gọt; model hay viết "null", "N/A" thay vì null."""
    if value is None:
        return None
    text = str(value).strip()
    if not text or text.lower() in ("null", "none", "n/a", "không có", "không rõ"):
        return None
    return text


def _confidence(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return round(min(1.0, max(0.0, number)), 3)


def _sequence(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def ground(quote: str | None, sequence: int | None, texts: dict[int, str]) -> int | None:
    """Số thứ tự đoạn chứa câu trích.

    Model đôi khi trích đúng câu nhưng ghi lệch số dòng: dò lại theo nội dung.
    Không tìm thấy thì giữ số model đưa nếu số đó có thật.
    """
    needle = _norm(quote).strip(" .,\"'“”…") if quote else ""
    if needle:
        if sequence in texts and needle in _norm(texts[sequence]):
            return sequence
        for seq, text in texts.items():
            if needle in _norm(text):
                return seq
    return sequence if sequence in texts else None


def normalize(
    raw: dict[str, Any], segments: list[dict[str, Any]], template_sections: list[str] | None = None
) -> dict[str, Any]:
    """Đưa câu trả lời về đúng hình dạng hợp đồng analysis.completed."""
    texts = {int(s["sequence"]): str(s["text"]) for s in segments}

    def evidence(item: dict[str, Any]) -> dict[str, Any]:
        quote = _text(item.get("quote"))
        return {"quote": quote, "transcriptSequence": ground(quote, _sequence(item.get("transcriptSequence")), texts)}

    decisions = []
    for item in raw.get("decisions") or []:
        if not isinstance(item, dict) or not _text(item.get("title")):
            continue
        decisions.append({"title": _text(item["title"]), "description": _text(item.get("description")), **evidence(item)})

    action_items = []
    for item in raw.get("actionItems") or []:
        if not isinstance(item, dict) or not _text(item.get("title")):
            continue
        priority = str(item.get("priority") or "").strip().lower()
        action_items.append(
            {
                "title": _text(item["title"]),
                "description": _text(item.get("description")),
                "assigneeHint": _text(item.get("assigneeHint")),
                "deadlineRawText": _text(item.get("deadlineRawText")),
                "priority": priority if priority in PRIORITIES else "medium",
                "confidence": _confidence(item.get("confidence")),
                **evidence(item),
            }
        )

    open_issues = []
    for item in raw.get("openIssues") or []:
        title = _text(item.get("title") if isinstance(item, dict) else item)
        if title:
            open_issues.append(title)

    # Giữ đúng các mục và thứ tự của mẫu; mục model bỏ sót thì ghi "Không có".
    written = {}
    for item in raw.get("sections") or []:
        if isinstance(item, dict) and _text(item.get("title")):
            written[_text(item["title"]).casefold()] = _text(item.get("content")) or ""
    sections = [
        {"title": t.strip(), "content": written.get(t.strip().casefold()) or "Không có"}
        for t in template_sections or []
        if t and t.strip()
    ]

    return {
        "summary": _text(raw.get("summary")) or "",
        "decisions": decisions,
        "open_issues": open_issues,
        "action_items": action_items,
        "sections": sections,
    }


# ---------- Gọi model ----------


class LlmAnalyzer:
    def __init__(
        self,
        settings: Settings | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        anthropic_client: Any = None,
    ) -> None:
        self.settings = settings or Settings.from_env()
        self._transport = transport
        self._anthropic = anthropic_client

    async def analyze(
        self,
        meeting_id: str,
        transcript_version_id: str,
        language: str,
        segments: list[dict[str, Any]] | None = None,
        template_sections: list[str] | None = None,
        people: list[str] | None = None,
    ) -> AnalysisResult:
        segments = [s for s in segments or [] if str(s.get("text") or "").strip()]
        if not segments:
            # Không có lời nào thì không có gì để tóm tắt; đừng để model bịa.
            log.warning("Transcript %s rỗng, bỏ qua LLM", transcript_version_id)
            return AnalysisResult(run_id=str(uuid.uuid4()), model="none")

        messages = build_messages(segments, language, template_sections, people)
        attempts = self._attempts()
        errors: list[str] = []
        async with httpx.AsyncClient(
            base_url=self.settings.base_url,
            headers={"Authorization": f"Bearer {self.settings.api_key}"},
            # Thời gian chờ giữa hai mẩu dữ liệu; tổng thời gian giới hạn bằng timeout_s.
            timeout=httpx.Timeout(180.0, connect=15.0),
            transport=self._transport,
        ) as client:
            for provider, model in attempts:
                try:
                    if provider == "anthropic":
                        content = await self._complete_anthropic(model, messages)
                    else:
                        content = await self._complete(client, model, messages)
                    result = normalize(parse_json(content), segments, template_sections)
                except (httpx.HTTPError, LlmError, asyncio.TimeoutError) as err:
                    reason = str(err) or type(err).__name__
                    log.warning("Model %s không dùng được cho %s: %s", model, meeting_id, reason)
                    errors.append(f"{model}: {reason}")
                    continue
                log.info(
                    "LLM %s: %d công việc, %d quyết định, %d vấn đề mở",
                    model,
                    len(result["action_items"]),
                    len(result["decisions"]),
                    len(result["open_issues"]),
                )
                return AnalysisResult(run_id=str(uuid.uuid4()), model=model, **result)
        raise LlmError("; ".join(errors))

    def _attempts(self) -> list[tuple[str, str]]:
        """Thứ tự (nhà cung cấp, model) để thử: hỏng cái trước thì sang cái sau."""
        s = self.settings
        if s.provider == "anthropic":
            # Model chính của FPT chậm (~1 phút) nên chỉ lấy model dự phòng nhanh.
            fallback = [("openai", s.fallback_model)] if s.api_key and s.fallback_model else []
            return [("anthropic", s.anthropic_model)] + fallback
        return [("openai", m) for m in (s.model, s.fallback_model) if m]

    async def _complete_anthropic(self, model: str, messages: list[dict[str, str]]) -> str:
        if self._anthropic is None:
            self._anthropic = new_claude_client()
        return await asyncio.wait_for(
            complete_claude(
                self._anthropic, model, messages, self.settings.anthropic_max_tokens, self.settings.anthropic_effort
            ),
            timeout=self.settings.timeout_s,
        )

    async def _complete(self, client: httpx.AsyncClient, model: str, messages: list[dict[str, str]]) -> str:
        # Truyền luồng: mô hình suy luận có thể nghĩ hơn một phút trước khi ra
        # chữ đầu tiên; gọi thường thì cổng dịch vụ trả 524 (hết giờ chờ), còn
        # luồng thì token suy luận chảy về liên tục nên kết nối không bị cắt.
        body = {
            "model": model,
            "messages": messages,
            "temperature": self.settings.temperature,
            "max_tokens": self.settings.max_tokens,
            "stream": True,
        }
        return await asyncio.wait_for(self._stream(client, body), timeout=self.settings.timeout_s)

    async def _stream(self, client: httpx.AsyncClient, body: dict[str, Any]) -> str:
        return await stream_completion(client, body)


def new_claude_client() -> Any:
    """Key lấy từ ANTHROPIC_API_KEY; SDK tự thử lại lỗi tạm (429, 5xx) 2 lần."""
    import anthropic

    return anthropic.AsyncAnthropic()


async def complete_claude(
    client: Any, model: str, messages: list[dict[str, str]], max_tokens: int, effort: str, think: bool = True
) -> str:
    """Gọi Claude theo luồng (max_tokens lớn, gọi thường có thể quá giờ chờ của SDK).

    Dùng chung cho phân tích biên bản và hỏi đáp (knowledge_qa.py). think=False tắt
    suy luận cho việc cần trả lời ngay; chỉ Haiku 5.5 nhận (Opus, Sonnet 5.5 báo lỗi 400).
    """
    import anthropic

    system = "\n\n".join(m["content"] for m in messages if m["role"] == "system")
    conversation = [m for m in messages if m["role"] != "system"]
    extra: dict[str, Any] = {} if think or not model.startswith("claude-haiku") else {"thinking": {"type": "disabled"}}
    try:
        async with client.messages.stream(
            model=model,
            max_tokens=max_tokens,
            system=system,
            messages=conversation,
            output_config={"effort": effort},
            **extra,
        ) as stream:
            message = await stream.get_final_message()
    except anthropic.APIError as err:
        raise LlmError(f"Claude: {type(err).__name__}: {str(err)[:300]}") from err
    if message.stop_reason == "max_tokens":
        raise LlmError("hết max_tokens trước khi trả xong JSON")
    if message.stop_reason == "refusal":
        category = getattr(message.stop_details, "category", None)
        raise LlmError(f"Claude từ chối trả lời ({category})")
    log.info("Claude %s: %d token vào, %d token ra", model, message.usage.input_tokens, message.usage.output_tokens)
    return "".join(block.text for block in message.content if block.type == "text")


async def stream_completion(client: httpx.AsyncClient, body: dict[str, Any]) -> str:
    """Gọi /chat/completions theo luồng, ghép phần nội dung (bỏ phần suy luận).

    Dùng chung cho phân tích biên bản và hỏi đáp (knowledge_qa.py).
    """
    parts: list[str] = []
    finish = None
    async with client.stream("POST", "/chat/completions", json=body) as response:
        if response.status_code != 200:
            # Thân lỗi của gateway (402 hết tiền, 404 sai tên model…) giúp biết sửa gì.
            text = (await response.aread()).decode("utf-8", "replace")
            raise LlmError(f"HTTP {response.status_code}: {text[:300]}")
        if "json" in response.headers.get("content-type", ""):
            # Gateway bỏ qua stream và trả một cục JSON như gọi thường.
            choice = (json.loads(await response.aread()).get("choices") or [{}])[0]
            parts.append((choice.get("message") or {}).get("content") or "")
            finish = choice.get("finish_reason")
        else:
            async for line in response.aiter_lines():
                line = line.strip()
                if not line.startswith("data:"):
                    continue
                data = line[len("data:") :].strip()
                if data == "[DONE]":
                    break
                try:
                    chunk = json.loads(data)
                except ValueError:
                    continue
                if chunk.get("error"):
                    raise LlmError(f"lỗi giữa luồng: {str(chunk['error'])[:300]}")
                for choice in chunk.get("choices") or []:
                    # Bỏ reasoning_content: chỉ phần nội dung mới là JSON kết quả.
                    content = (choice.get("delta") or {}).get("content")
                    if content:
                        parts.append(content)
                    if choice.get("finish_reason"):
                        finish = choice["finish_reason"]
    if finish == "length":
        raise LlmError("hết max_tokens trước khi trả xong JSON")
    return "".join(parts)
