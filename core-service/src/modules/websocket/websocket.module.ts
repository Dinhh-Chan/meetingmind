import { scaffoldCrud } from "@config/controller/scaffold-crud";
import { Module } from "@nestjs/common";
import { WebSocketGatewayService } from "./websocket.gateway";
import { WebSocketController } from "./websocket.controller";
import { ConnectionManagerService } from "./services/connection-manager.service";

@Module({
    controllers: scaffoldCrud([WebSocketController]),
    providers: [WebSocketGatewayService, ConnectionManagerService],
    exports: [ConnectionManagerService, WebSocketGatewayService],
})
export class WebSocketModule {}
