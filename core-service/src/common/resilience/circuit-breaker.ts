/**
 * Circuit breaker cho lời gọi từ Core sang một service khác.
 *
 * - CLOSED: gọi bình thường, đếm số lần lỗi hạ tầng liên tiếp.
 * - OPEN: lỗi liên tiếp chạm ngưỡng → từ chối ngay (không chờ timeout) trong
 *   `openMs`, để request của người dùng không treo theo service đang hỏng.
 * - HALF_OPEN: hết `openMs` thì cho đúng một lời gọi thử đi qua; thành công
 *   thì đóng mạch, lỗi thì mở lại.
 *
 * Chỉ lỗi hạ tầng (mất kết nối, timeout, 5xx) mới tính. Lỗi nghiệp vụ 4xx là
 * service phía sau vẫn khoẻ và trả lời đúng, nên không làm mở mạch.
 */
export enum CircuitState {
    CLOSED = "closed",
    OPEN = "open",
    HALF_OPEN = "half-open",
}

export interface CircuitSnapshot {
    state: CircuitState;
    consecutiveFailures: number;
    /** Số ms còn lại trước khi cho lời gọi thử (chỉ có khi OPEN). */
    retryInMs?: number;
}

export class CircuitBreaker {
    private state = CircuitState.CLOSED;
    private failures = 0;
    private openedAt = 0;
    private probeInFlight = false;

    constructor(
        readonly name: string,
        private readonly failureThreshold: number,
        private readonly openMs: number,
        private readonly now: () => number = Date.now,
    ) {}

    /** Có được gọi lúc này không. HALF_OPEN chỉ cho một lời gọi thử mỗi lần. */
    tryAcquire(): boolean {
        if (this.state === CircuitState.OPEN) {
            if (this.now() - this.openedAt < this.openMs) return false;
            this.state = CircuitState.HALF_OPEN;
            this.probeInFlight = false;
        }
        if (this.state === CircuitState.HALF_OPEN) {
            if (this.probeInFlight) return false;
            this.probeInFlight = true;
        }
        return true;
    }

    onSuccess() {
        this.state = CircuitState.CLOSED;
        this.failures = 0;
        this.probeInFlight = false;
    }

    onFailure() {
        this.probeInFlight = false;
        if (this.state === CircuitState.HALF_OPEN) {
            this.open();
            return;
        }
        this.failures += 1;
        if (this.failures >= this.failureThreshold) this.open();
    }

    snapshot(): CircuitSnapshot {
        const retryInMs =
            this.state === CircuitState.OPEN
                ? Math.max(0, this.openMs - (this.now() - this.openedAt))
                : undefined;
        return {
            state: this.state,
            consecutiveFailures: this.failures,
            retryInMs,
        };
    }

    private open() {
        this.state = CircuitState.OPEN;
        this.openedAt = this.now();
    }
}
