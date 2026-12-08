import { ExternalTaskLinkModule } from "@module/external-task-link/external-task-link.module";
import { IntegrationModule } from "@module/integration/integration.module";
import { MessagingModule } from "@module/messaging/messaging.module";
import { SyncJobModule } from "@module/sync-job/sync-job.module";
import { Module } from "@nestjs/common";
import { TaskSyncConfigProvider } from "./common/config";
import { TaskSyncConsumer } from "./consumers/task-sync.consumer";
import { TaskUpdateConsumer } from "./consumers/task-update.consumer";
import { HttpClient } from "./services/http-client.service";
import { IntegrationRegistryService } from "./services/integration-registry.service";
import { TaskSyncService } from "./services/task-sync.service";
import { TelegramClient } from "./services/telegram.client";
import { TrelloClient } from "./services/trello.client";
import { TrelloTwoWayService } from "./services/trello-two-way.service";

/**
 * Đồng bộ công việc đã duyệt ra ngoài.
 * - Lúc duyệt: tạo thẻ Trello, báo tin Telegram (`task.sync.requested` →
 *   `task.sync.completed`).
 * - Sau đó, hai chiều với thẻ Trello: task sửa trong MeetingMind thì sửa thẻ
 *   (`task.updated`); thẻ sửa trên Trello thì báo Core (`task.external.changed`).
 */
@Module({
    imports: [
        IntegrationModule,
        ExternalTaskLinkModule,
        SyncJobModule,
        MessagingModule,
    ],
    providers: [
        TaskSyncConfigProvider,
        HttpClient,
        TrelloClient,
        TelegramClient,
        IntegrationRegistryService,
        TaskSyncService,
        TaskSyncConsumer,
        TrelloTwoWayService,
        TaskUpdateConsumer,
    ],
})
export class TaskSyncModule {}
