import { MessagingModule } from "@module/messaging/messaging.module";
import { SyncJobModule } from "@module/sync-job/sync-job.module";
import { Module } from "@nestjs/common";
import { SyncMonitorController } from "./controllers/sync-monitor.controller";
import { CoreAccessClient } from "./services/core-access.client";

/** API REST theo dõi đồng bộ công việc và hàng đợi lỗi. */
@Module({
    imports: [SyncJobModule, MessagingModule],
    controllers: [SyncMonitorController],
    providers: [CoreAccessClient],
})
export class SyncMonitorModule {}
