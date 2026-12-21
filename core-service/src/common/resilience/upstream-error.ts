import { ApiError } from "@config/exception/api-error";
import { ErrorCode } from "@config/exception/error-code";
import { UpstreamFailure } from "./resilient-call";

/**
 * Đổi lỗi hạ tầng thành mã HTTP cho người dùng: quá giờ chờ → 504,
 * mất kết nối / circuit mở / 5xx → 503 (mã lỗi riêng của từng tính năng).
 */
export function upstreamToApiError(
    err: UpstreamFailure,
    unavailable: ErrorCode,
): ApiError {
    if (err.kind === "timeout")
        return ApiError.GatewayTimeout("error-ai-timeout", {
            upstream: err.upstream,
        });
    return ApiError.ServiceUnavailable(unavailable, { upstream: err.upstream });
}

export const AI_UPSTREAM = "ai-service";
