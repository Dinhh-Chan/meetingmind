import { scaffoldCrud } from "@config/controller/scaffold-crud";
import { OneSignalModule } from "@module/one-signal/one-signal.module";
import { Entity } from "@module/repository";
import { RepositoryProvider } from "@module/repository/common/repository";
import { Module } from "@nestjs/common";
import { NotificationController } from "./notification.controller";
import { NotificationService } from "./notification.service";
import { NotificationSqlRepository } from "./repository/notification-sql.repository";

@Module({
    imports: [OneSignalModule],
    providers: [
        NotificationService,
        RepositoryProvider(Entity.NOTIFICATION, NotificationSqlRepository),
    ],
    controllers: scaffoldCrud([NotificationController]),
})
export class NotificationModule {}
