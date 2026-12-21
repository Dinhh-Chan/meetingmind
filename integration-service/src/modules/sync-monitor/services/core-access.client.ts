import { ApiError } from "@config/exception/api-error";
import { Injectable, Logger } from "@nestjs/common";
import { createHash } from "crypto";

/** Vai trò được xem và thao tác đồng bộ của một workspace. */
const MANAGER_ROLES = new Set(["OWNER", "ADMIN"]);
/** Không kết nối được: request chưa tới core, gửi lại vô hại. */
const NOT_DELIVERED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ECONNRESET"]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Hỏi core-service người gọi có phải chủ/quản trị viên workspace không. Quyền
 * thuộc về core (dữ liệu thành viên ở schema core), integration-service không
 * đọc thẳng bảng của service khác mà gọi API của core bằng chính token người dùng.
 *
 * Lời gọi có timeout, thử lại khi lỗi kết nối (GET, đọc dữ liệu: an toàn), và
 * cache 30 giây để không gọi core mỗi request.
 */
@Injectable()
export class CoreAccessClient {
    private readonly logger = new Logger(CoreAccessClient.name);
    private readonly baseUrl = (process.env.CORE_SERVICE_URL || "http://core-service:3010").replace(/\/+$/, "");
    private readonly timeoutMs = Number(process.env.CORE_TIMEOUT_MS || 3000);
    private readonly retryDelays = [200, 500];
    private readonly cache = new Map<string, { roles: Map<string, string>; at: number }>();
    private readonly ttlMs = 30_000;

    /** Ném 403 nếu không phải chủ/quản trị viên, 503/504 nếu không hỏi được core. */
    async assertManager(authorization: string | undefined, workspaceId: string) {
        if (!workspaceId) throw ApiError.BadRequest("error-workspace-required");
        const roles = await this.rolesOf(authorization ?? "");
        if (!MANAGER_ROLES.has(roles.get(workspaceId) ?? "")) {
            throw ApiError.Forbidden("error-workspace-forbidden", { workspaceId });
        }
    }

    /** Các workspace người gọi quản lý (để lọc danh sách). */
    async managedWorkspaces(authorization: string | undefined): Promise<string[]> {
        const roles = await this.rolesOf(authorization ?? "");
        return [...roles].filter(([, role]) => MANAGER_ROLES.has(role)).map(([id]) => id);
    }

    private async rolesOf(authorization: string): Promise<Map<string, string>> {
        const key = createHash("sha256").update(authorization).digest("hex");
        const hit = this.cache.get(key);
        if (hit && Date.now() - hit.at < this.ttlMs) return hit.roles;
        const body = await this.fetchWorkspaces(authorization);
        const list: { _id: string; role?: string }[] = Array.isArray(body?.data) ? body.data : [];
        const roles = new Map(list.map((w) => [w._id, String(w.role ?? "")]));
        this.cache.set(key, { roles, at: Date.now() });
        return roles;
    }

    private async fetchWorkspaces(authorization: string) {
        for (let attempt = 0; ; attempt++) {
            try {
                const res = await fetch(`${this.baseUrl}/me/workspaces`, {
                    headers: { Authorization: authorization },
                    signal: AbortSignal.timeout(this.timeoutMs),
                });
                if (res.status === 401) throw ApiError.Unauthorized("error-unauthorized");
                if (res.status >= 500) {
                    throw Object.assign(new Error(`HTTP ${res.status}`), { cause: { code: "ECONNREFUSED" } });
                }
                return (await res.json()) as { data?: unknown };
            } catch (err) {
                if (err instanceof ApiError) throw err;
                const timedOut = (err as Error)?.name === "TimeoutError";
                const code = (err as { cause?: { code?: string } })?.cause?.code ?? "";
                const retryable = NOT_DELIVERED.has(code) || timedOut;
                if (retryable && attempt < this.retryDelays.length) {
                    await sleep(this.retryDelays[attempt]);
                    continue;
                }
                this.logger.warn(`Gọi core /me/workspaces lỗi: ${timedOut ? "timeout" : code || (err as Error)?.message}`);
                throw timedOut ? ApiError.GatewayTimeout("error-core-timeout") : ApiError.ServiceUnavailable("error-core-unavailable");
            }
        }
    }
}
