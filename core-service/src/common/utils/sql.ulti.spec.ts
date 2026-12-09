import { OperatorType } from "@common/constant";
import { FilterItemDto } from "@common/dto/filter-item.dto";
import { Op } from "sequelize";
import { inspect } from "util";
import { SqlUtil } from "./sql.ulti";

const ATTACK = "x' OR '1'='1";

/** Lấy chuỗi SQL thô Sequelize sẽ chèn cho toán tử "khác" (is distinct from ...). */
function rawOf(where: unknown, field: string): string {
    const clause = (where as Record<string, Record<symbol, { val: string }>>)[
        field
    ];
    return clause[Op.is].val;
}

describe("SqlUtil – chống SQL injection trong SQL thô", () => {
    it("$ne: nhân đôi dấu nháy đơn để giá trị không thoát khỏi chuỗi", () => {
        const where = SqlUtil.getCondition(
            { name: { $ne: ATTACK } } as never,
            [],
        );
        expect(rawOf(where, "name")).toBe("distinct from 'x'' OR ''1''=''1'");
    });

    it("filter NOT_EQUAL: cùng cách escape", () => {
        const filters = [
            {
                field: "name",
                operator: OperatorType.NOT_EQUAL,
                values: [ATTACK],
            },
        ] as FilterItemDto[];
        const where = SqlUtil.getCondition({} as never, filters as never);
        const flat = inspect(where, { depth: 10 });
        expect(flat).toContain("distinct from 'x'' OR ''1''=''1'");
        expect(flat).not.toContain("'x' OR '1'='1'");
    });

    it("filterToListRawQuery: escape cả giá trị và tên cột", () => {
        const [sql] = SqlUtil.filterToListRawQuery([
            { field: 'na"me', operator: OperatorType.EQUAL, values: [ATTACK] },
        ] as FilterItemDto[]);
        expect(sql).toBe(`"na""me" = 'x'' OR ''1''=''1'`);
    });

    it("conditionToListRawQuery: dùng tên cột, không dùng chỉ số mảng", () => {
        expect(
            SqlUtil.conditionToListRawQuery({ status: "done", count: 2 }),
        ).toEqual([`"status" = 'done'`, `"count" = 2`]);
    });

    it("$inc chỉ nhận số", () => {
        const ok = SqlUtil.getUpdate({ $inc: { views: 1 } }) as Record<
            string,
            { val: string }
        >;
        expect(ok.views.val).toBe(`"views" + 1`);
        expect(() =>
            SqlUtil.getUpdate({ $inc: { views: "1; DROP TABLE x" } }),
        ).toThrow();
    });
});
