jest.mock("p-limit", () => ({ __esModule: true, default: () => (fn: () => unknown) => fn() }));

import { previewType } from "./knowledge.service";

describe("Kiểu nội dung khi xem trước tài liệu", () => {
    it("theo đuôi tệp trong danh sách nhận lúc tải lên", () => {
        expect(previewType("Bien ban.PDF")).toBe("application/pdf");
        expect(previewType("anh.jpg")).toBe("image/jpeg");
        expect(previewType("ghi-chu.md")).toBe("text/markdown; charset=utf-8");
        expect(previewType("log.txt")).toBe("text/plain; charset=utf-8");
        expect(previewType("bien-ban.docx")).toBe(
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        );
    });

    it("đuôi lạ (kể cả html, svg) trả nhị phân để trình duyệt không hiển thị", () => {
        expect(previewType("trang.html")).toBe("application/octet-stream");
        expect(previewType("hinh.svg")).toBe("application/octet-stream");
        expect(previewType("khong-duoi")).toBe("application/octet-stream");
    });
});
