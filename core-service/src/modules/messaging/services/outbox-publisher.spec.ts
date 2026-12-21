import { OutboxStatus } from "@module/outbox-event/common/constant";
import { OutboxEventModel } from "@module/outbox-event/models/outbox-event.model";
import { Transaction } from "sequelize";
import { OutboxPublisherService } from "./outbox-publisher.service";

jest.mock("p-limit", () => ({
    __esModule: true,
    default: () => (fn: () => unknown) => fn(),
}));

/** Đọc outbox theo lô, khoá hàng bằng FOR UPDATE SKIP LOCKED trong một giao dịch. */
describe("OutboxPublisherService", () => {
    const row = (id: string) => ({
        get: () => ({
            _id: id,
            eventType: "task.sync.requested",
            retryCount: 0,
            payload: { eventId: `e-${id}` },
        }),
    });

    const setup = (publishFails = false) => {
        const tx = { commit: jest.fn(), rollback: jest.fn().mockResolvedValue(undefined) };
        const outboxEventService = { updateById: jest.fn().mockResolvedValue({}) };
        const amqp = {
            publish: publishFails
                ? jest.fn().mockRejectedValue(new Error("broker down"))
                : jest.fn().mockResolvedValue(true),
        };
        const sequelize = { transaction: jest.fn().mockResolvedValue(tx) };
        const findAll = jest
            .spyOn(OutboxEventModel, "findAll")
            .mockResolvedValue([row("o1"), row("o2")] as never);
        const service = new OutboxPublisherService(
            outboxEventService as never,
            amqp as never,
            sequelize as never,
        );
        return { service, tx, findAll, outboxEventService, amqp };
    };

    afterEach(() => jest.restoreAllMocks());

    it("nhận lô bằng SKIP LOCKED, đánh dấu đã phát trong cùng giao dịch rồi commit", async () => {
        const { service, tx, findAll, outboxEventService, amqp } = setup();
        await service.flush();

        expect(findAll).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { status: OutboxStatus.PENDING },
                transaction: tx,
                lock: Transaction.LOCK.UPDATE,
                skipLocked: true,
                limit: 50,
            }),
        );
        expect(amqp.publish).toHaveBeenCalledTimes(2);
        expect(outboxEventService.updateById).toHaveBeenCalledWith(
            null,
            "o1",
            expect.objectContaining({ status: OutboxStatus.PUBLISHED }),
            { transaction: tx },
        );
        expect(tx.commit).toHaveBeenCalledTimes(1);
        expect(tx.rollback).not.toHaveBeenCalled();
    });

    it("broker lỗi: tăng retryCount (vẫn trong giao dịch), không đánh dấu đã phát", async () => {
        const { service, tx, outboxEventService } = setup(true);
        await service.flush();

        expect(outboxEventService.updateById).toHaveBeenCalledWith(
            null,
            "o1",
            { retryCount: 1 },
            { transaction: tx },
        );
        expect(outboxEventService.updateById).not.toHaveBeenCalledWith(
            null,
            expect.anything(),
            expect.objectContaining({ status: OutboxStatus.PUBLISHED }),
            expect.anything(),
        );
        expect(tx.commit).toHaveBeenCalledTimes(1);
    });

    it("đọc outbox lỗi: rollback để nhả khoá hàng", async () => {
        const { service, tx, findAll } = setup();
        findAll.mockRejectedValueOnce(new Error("db down"));
        await service.flush();

        expect(tx.rollback).toHaveBeenCalledTimes(1);
        expect(tx.commit).not.toHaveBeenCalled();
    });
});
