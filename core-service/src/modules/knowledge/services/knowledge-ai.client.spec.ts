import { of } from "rxjs";
import { KnowledgeAiClient } from "./knowledge-ai.client";

/** Core gọi ai-service theo kiểu REST: đọc bằng GET, đổi tên PATCH, xoá DELETE. */
describe("KnowledgeAiClient", () => {
    const setup = (data: unknown) => {
        const http = { request: jest.fn().mockReturnValue(of({ data })) };
        const config = {
            get: () => ({ serviceUrl: "http://ai:8000", internalToken: "t", knowledgeTimeoutMs: 1000 }),
        };
        const upstreams = {
            call: jest.fn((_name: string, _opts: unknown, fn: () => unknown) => fn()),
        };
        const client = new KnowledgeAiClient(http as never, config as never, upstreams as never);
        return { client, http, upstreams };
    };
    const key = { workspaceId: "w1", userId: "u1", threadId: "a/b" };

    it("danh sách hội thoại: GET kèm query, được thử lại", async () => {
        const { client, http, upstreams } = setup([{ threadId: "t1" }]);
        await client.listThreads({ workspaceId: "w1", userId: "u1" });
        expect(http.request).toHaveBeenCalledWith(
            expect.objectContaining({
                method: "GET",
                url: "http://ai:8000/internal/knowledge/threads",
                params: { workspaceId: "w1", userId: "u1" },
                data: undefined,
            }),
        );
        expect(upstreams.call.mock.calls[0][1]).toEqual({ idempotent: true });
    });

    it("đọc, đổi tên, xoá: threadId trên đường dẫn (đã mã hoá)", async () => {
        const { client, http } = setup({});
        await client.getThread(key);
        await client.renameThread({ ...key, title: "Mới" });
        await client.deleteThread(key);
        const calls = http.request.mock.calls.map(([c]) => [c.method, c.url]);
        expect(calls).toEqual([
            ["GET", "http://ai:8000/internal/knowledge/threads/a%2Fb"],
            ["PATCH", "http://ai:8000/internal/knowledge/threads/a%2Fb"],
            ["DELETE", "http://ai:8000/internal/knowledge/threads/a%2Fb"],
        ]);
        expect(http.request.mock.calls[1][0].data).toEqual({ workspaceId: "w1", userId: "u1", title: "Mới" });
    });

    it("hỏi đáp vẫn là POST và KHÔNG thử lại (tạo tin nhắn mới); /sources là POST chỉ đọc nên được thử lại", async () => {
        const { client, http, upstreams } = setup({ answer: "ok" });
        await client.ask({ workspaceId: "w1", userId: "u1", question: "?", meetingIds: [] });
        await client.sources({ workspaceId: "w1", meetingIds: ["m1"] });
        expect(http.request.mock.calls.map(([c]) => c.method)).toEqual(["POST", "POST"]);
        expect(upstreams.call.mock.calls.map(([, o]) => o)).toEqual([
            { idempotent: false },
            { idempotent: true },
        ]);
    });
});
