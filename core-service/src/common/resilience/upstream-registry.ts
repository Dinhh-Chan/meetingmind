import { Configuration } from "@config/configuration";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { CircuitBreaker, CircuitSnapshot } from "./circuit-breaker";
import { CallOptions, resilientCall, RetryPolicy } from "./resilient-call";

/**
 * Một circuit breaker cho mỗi service phía sau, dùng chung giữa các client
 * (hỏi đáp tri thức, nhận giọng cùng gọi ai-service nên chung một mạch).
 */
@Injectable()
export class UpstreamRegistry {
    private readonly breakers = new Map<string, CircuitBreaker>();
    readonly policy: RetryPolicy;
    private readonly threshold: number;
    private readonly openMs: number;

    constructor(configService: ConfigService<Configuration>) {
        const r = configService.get("resilience", { infer: true });
        this.policy = {
            enabled: r.enabled,
            retries: r.retries,
            baseDelayMs: r.retryBaseMs,
        };
        this.threshold = r.circuitFailureThreshold;
        this.openMs = r.circuitOpenMs;
    }

    breaker(name: string): CircuitBreaker {
        let b = this.breakers.get(name);
        if (!b) {
            b = new CircuitBreaker(name, this.threshold, this.openMs);
            this.breakers.set(name, b);
        }
        return b;
    }

    call<T>(
        name: string,
        options: CallOptions,
        fn: () => Promise<T>,
    ): Promise<T> {
        return resilientCall(this.breaker(name), this.policy, options, fn);
    }

    snapshot(): Record<string, CircuitSnapshot> {
        return Object.fromEntries(
            [...this.breakers].map(([k, b]) => [k, b.snapshot()]),
        );
    }
}
