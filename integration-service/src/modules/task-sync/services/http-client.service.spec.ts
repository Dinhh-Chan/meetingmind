import { ProviderError } from "../common/provider-error";
import { HttpClient } from "./http-client.service";

class FastClient extends HttpClient {
    protected sleep(): Promise<void> {
        return Promise.resolve();
    }
}

const netError = (code: string) =>
    Object.assign(new TypeError("fetch failed"), { cause: { code } });

const okResponse = () =>
    ({ status: 200, ok: true, text: async () => '{"ok":true}' }) as Response;

describe("HttpClient", () => {
    const realFetch = global.fetch;
    let fetchMock: jest.Mock;

    beforeEach(() => {
        fetchMock = jest.fn();
        global.fetch = fetchMock as unknown as typeof fetch;
    });
    afterEach(() => {
        global.fetch = realFetch;
    });

    it("thử lại khi mạng chập chờn rồi thành công", async () => {
        fetchMock
            .mockRejectedValueOnce(netError("ECONNRESET"))
            .mockRejectedValueOnce(netError("EAI_AGAIN"))
            .mockResolvedValueOnce(okResponse());
        const res = await new FastClient().request(
            "https://api.telegram.org/x",
            {
                method: "POST",
                body: { a: 1 },
            },
        );
        expect(res.data).toEqual({ ok: true });
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("hết lượt thử thì báo lỗi nêu host, không nêu đường dẫn", async () => {
        fetchMock.mockRejectedValue(netError("ETIMEDOUT"));
        await expect(
            new FastClient().request("https://api.telegram.org/botSECRET/send"),
        ).rejects.toThrow(
            new ProviderError("Không gọi được api.telegram.org: ETIMEDOUT"),
        );
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("POST quá giờ chờ phản hồi thì không gửi lại (tránh tin trùng)", async () => {
        fetchMock.mockRejectedValue(
            Object.assign(new Error("timeout"), { name: "TimeoutError" }),
        );
        await expect(
            new FastClient().request("https://api.telegram.org/x", {
                method: "POST",
                body: {},
                timeoutMs: 5,
            }),
        ).rejects.toThrow("quá 5ms không phản hồi");
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});
