import { scaffoldCrud } from "@config/controller/scaffold-crud";
import { Entity } from "@module/repository";
import { RepositoryProvider } from "@module/repository/common/repository";
import { TransactionProvider } from "@module/repository/common/transaction";
import { SqlTransaction } from "@module/repository/sequelize/sql.transaction";
import { Module } from "@nestjs/common";
import { UserImportController } from "./controller/user-import.controller";
import { UserController } from "./controller/user.controller";
import { UserSqlRepository } from "./repository/user-sql.repository";
import { UserImportService } from "./service/user-import.service";
import { UserService } from "./service/user.service";

@Module({
    controllers: [UserController, ...scaffoldCrud([UserImportController])],
    providers: [
        UserService,
        UserImportService,
        RepositoryProvider(Entity.USER, UserSqlRepository),
        TransactionProvider(SqlTransaction),
    ],
    exports: [UserService],
})
export class UserModule {}
