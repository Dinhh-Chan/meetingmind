import { scaffoldCrud } from "@config/controller/scaffold-crud";
import { QueueName } from "@common/constant";
import { AuthSqlRepository } from "@module/auth/repository/auth-sql.repository";
import { OneSignalProcessor } from "@module/one-signal/provider/one-signal.process";
import { Entity } from "@module/repository";
import { RepositoryProvider } from "@module/repository/common/repository";
import { UserTopicSqlRepository } from "@module/topic/repository/user-topic-sql.repository";
import { HttpModule } from "@nestjs/axios";
import { BullModule } from "@nestjs/bull";
import { Module } from "@nestjs/common";
import { OneSignalApiService } from "./one-signal-api.service";
import { OneSignalController } from "./one-signal.controller";
import { OneSignalService } from "./one-signal.service";
import { OneSignalUserSqlRepository } from "./repository/one-signal-user-sql.repository";

@Module({
    imports: [
        BullModule.registerQueue({
            name: QueueName.ONE_SIGNAL,
            defaultJobOptions: {
                attempts: 3,
                removeOnComplete: true,
                removeOnFail: true,
                timeout: 60000,
            },
        }),
        HttpModule.register({
            timeout: 5000,
            maxRedirects: 5,
        }),
    ],
    providers: [
        OneSignalService,
        OneSignalApiService,
        OneSignalProcessor,
        RepositoryProvider(
            Entity.ONE_SIGNAL_USER,
            OneSignalUserSqlRepository,
        ),
        RepositoryProvider(Entity.USER_TOPIC, UserTopicSqlRepository),
        RepositoryProvider(Entity.AUTH, AuthSqlRepository),
    ],
    controllers: scaffoldCrud([OneSignalController]),
    exports: [OneSignalService],
})
export class OneSignalModule {}
