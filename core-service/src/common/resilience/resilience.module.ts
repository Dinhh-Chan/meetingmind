import { Global, Module } from "@nestjs/common";
import { UpstreamRegistry } from "./upstream-registry";

@Global()
@Module({ providers: [UpstreamRegistry], exports: [UpstreamRegistry] })
export class ResilienceModule {}
