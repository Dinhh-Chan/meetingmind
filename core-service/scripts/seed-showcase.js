#!/usr/bin/env node
/**
 * Dữ liệu trình diễn (showcase) cho MeetingMind: một công ty phần mềm đã vận hành
 * vài tháng — 6 dự án, ~27 cuộc họp (đã duyệt, chờ duyệt, nháp, sắp tới) kèm
 * transcript, biên bản, quyết định, task đủ trạng thái, phụ thuộc, ghi chú và
 * cảnh báo rủi ro. Chỉ ghi vào schema của core-service.
 *
 *   SEED_SHOWCASE=1 node scripts/seed-showcase.js
 *   docker compose exec -e SEED_SHOWCASE=1 -e SEED_SHOWCASE_MEMBERS="admin=...,dinh=...,my=...,giang=..." \
 *       core-service node scripts/seed-showcase.js
 *   (thêm -e SEED_SHOWCASE_DRY_RUN=1 để chạy thử: ghi rồi ROLLBACK, không lưu gì)
 *
 * Thành viên chính là tài khoản THẬT của nhóm (tìm theo username, không đổi gì
 * trên tài khoản): thiếu tài khoản nào thì dừng, không ghi gì. Đồng nghiệp và
 * khách hàng hư cấu được tạo với email @demo.meetingmind.vn và mật khẩu ngẫu
 * nhiên (không ai đăng nhập bằng họ).
 *
 * Chạy lại bao nhiêu lần cũng được: mọi dòng có `workspaceId` của workspace này
 * bị xoá rồi tạo lại; không đụng workspace khác. Sau khi ghi, phát lệnh lập chỉ
 * mục tri thức qua outbox (như ứng dụng làm khi duyệt biên bản) để hỏi đáp và
 * bot trả lời được từ dữ liệu này.
 */
"use strict";

try {
    require("dotenv").config({ path: require("path").resolve(__dirname, "..", ".env"), quiet: true });
} catch {
    /* dotenv không bắt buộc */
}

const crypto = require("crypto");
const { Client } = require("pg");
const { hash } = require("bcryptjs");

if (process.env.SEED_SHOWCASE !== "1") {
    console.error("[seed-showcase] Từ chối chạy: đặt SEED_SHOWCASE=1 để xác nhận ghi dữ liệu trình diễn.");
    process.exit(1);
}

const SCHEMA = process.env.SQL_SCHEMA || "core";
if (!/^[a-z_][a-z0-9_]*$/i.test(SCHEMA)) {
    console.error("[seed-showcase] SQL_SCHEMA không hợp lệ.");
    process.exit(1);
}
const SLUG = "anh-duong-software";
/** Chạy hết mọi lệnh ghi rồi ROLLBACK: kiểm tra script với schema thật mà không lưu gì. */
const DRY_RUN = process.env.SEED_SHOWCASE_DRY_RUN === "1";
const WORKSPACE_NAME = "Công ty Phần mềm Ánh Dương";

/* ------------------------------------------------------------------ id */

const KIND = {
    workspace: 1, user: 2, project: 3, projectMember: 4, workspaceMember: 5, meeting: 6,
    participant: 7, agenda: 8, transcript: 9, segment: 10, alias: 11, minutes: 12,
    minutesVersion: 13, batch: 14, reviewItem: 15, task: 16, decision: 17, note: 18,
    risk: 19, job: 20, activity: 21, dependency: 22, taskCitation: 23, decisionCitation: 24,
    setting: 25,
};
const counters = {};
const id = (kind, n) => {
    const seq = n ?? (counters[kind] = (counters[kind] ?? 0) + 1);
    return "dc00" + KIND[kind].toString(16).padStart(2, "0") + seq.toString(16).padStart(18, "0");
};
const WORKSPACE_ID = id("workspace", 1);

/* ---------------------------------------------------------------- time */

const NOW = new Date();
const vnDay = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date(d));
const TODAY = vnDay(NOW);
const at = (days, hh = 9, mm = 0) => {
    const base = new Date(`${TODAY}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00+07:00`);
    return new Date(base.getTime() + days * 864e5);
};
/** Hạn công việc rơi cuối tuần thì dời về ngày làm việc gần nhất (T7 → T6, CN → T2). */
const workday = (days) => {
    const wd = new Date(`${vnDay(at(days, 12))}T00:00:00Z`).getUTCDay();
    return wd === 6 ? days - 1 : wd === 0 ? days + 1 : days;
};
const day = (days) => vnDay(at(workday(days), 12));
const deadlineAt = (days) => at(workday(days), 17);
/** Mã phòng Meet dạng abc-defg-hij, cố định theo khoá cuộc họp. */
const meetCode = (key) => {
    const h = crypto.createHash("sha1").update(`showcase:${key}`).digest();
    const letters = [...h].map((b) => String.fromCharCode(97 + (b % 26))).join("");
    return `${letters.slice(0, 3)}-${letters.slice(3, 7)}-${letters.slice(7, 10)}`;
};
const addMin = (d, min) => new Date(d.getTime() + min * 60e3);
const viDate = new Intl.DateTimeFormat("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", day: "2-digit", month: "2-digit", year: "numeric" });

/* --------------------------------------------------------------- people */

/**
 * Tài khoản thật của nhóm: tìm theo username, không sửa. Username lấy từ biến
 * SEED_SHOWCASE_MEMBERS (không ghi email thật vào repo công khai), dạng
 * "admin=<username>,dinh=<username>,my=<username>,giang=<username>".
 */
const REAL = {
    admin: { wsRole: "OWNER" },
    dinh: { wsRole: "ADMIN" },
    my: { wsRole: "MEMBER" },
    giang: { wsRole: "MEMBER" },
};
for (const pair of (process.env.SEED_SHOWCASE_MEMBERS || "").split(",")) {
    const [key, username] = pair.split("=").map((x) => x?.trim());
    if (REAL[key] && username) REAL[key].username = username;
}
const unset = Object.keys(REAL).filter((k) => !REAL[k].username);
if (unset.length) {
    console.error(`[seed-showcase] Thiếu username cho: ${unset.join(", ")}. Đặt SEED_SHOWCASE_MEMBERS="admin=...,dinh=...,my=...,giang=...".`);
    process.exit(1);
}
/** Đồng nghiệp và khách hàng hư cấu. */
const FAKE = {
    huy: { fullname: "Phạm Quốc Huy", first: "Huy", last: "Phạm Quốc", email: "huy.pham@demo.meetingmind.vn" },
    han: { fullname: "Lê Ngọc Hân", first: "Hân", last: "Lê Ngọc", email: "han.le@demo.meetingmind.vn" },
    khoa: { fullname: "Vũ Minh Khoa", first: "Khoa", last: "Vũ Minh", email: "khoa.vu@demo.meetingmind.vn" },
    tam: { fullname: "Đỗ Thanh Tâm", first: "Tâm", last: "Đỗ Thanh", email: "tam.do@demo.meetingmind.vn" },
    bao: { fullname: "Ngô Gia Bảo", first: "Bảo", last: "Ngô Gia", email: "bao.ngo@demo.meetingmind.vn" },
    phuong: { fullname: "Hoàng Thu Phương", first: "Phương", last: "Hoàng Thu", email: "phuong.hoang@demo.meetingmind.vn" },
    ducanh: { fullname: "Bùi Đức Anh", first: "Anh", last: "Bùi Đức", email: "ducanh.bui@demo.meetingmind.vn" },
    linh: { fullname: "Trịnh Mai Linh", first: "Linh", last: "Trịnh Mai", email: "linh.trinh@demo.meetingmind.vn" },
    lan: { fullname: "Nguyễn Thị Lan", first: "Lan", last: "Nguyễn Thị", email: "lan.nguyen@demo.meetingmind.vn", wsRole: "VIEWER" },
    son: { fullname: "Trần Văn Sơn", first: "Sơn", last: "Trần Văn", email: "son.tran@demo.meetingmind.vn", wsRole: "VIEWER" },
};

/* ------------------------------------------------------------- projects */

const PROJECTS = {
    saopay: {
        name: "Ví điện tử SaoPay – Ứng dụng di động",
        description:
            "Ứng dụng ví điện tử cho khách hàng SaoPay: nạp tiền, chuyển tiền, thanh toán hoá đơn điện nước, eKYC. " +
            "MVP 7 sprint, mục tiêu lên App Store và Google Play đầu tháng 1.",
        createdAt: -86,
        members: [["dinh", "PM", "BA"], ["giang", "MEMBER", "BACKEND"], ["huy", "MEMBER", "BACKEND"], ["khoa", "MEMBER", "FRONTEND"],
            ["han", "MEMBER", "FRONTEND"], ["tam", "MEMBER", "QA"], ["phuong", "MEMBER", "DESIGN"], ["my", "MEMBER", "BA"], ["lan", "VIEWER", "CLIENT"]],
    },
    tuyensinh: {
        name: "Cổng tuyển sinh trực tuyến – ĐH Hồng Lĩnh",
        description:
            "Cổng đăng ký xét tuyển trực tuyến cho Đại học Hồng Lĩnh: nộp hồ sơ, thanh toán lệ phí bằng QR, tra cứu trạng thái. " +
            "Mở đăng ký 15/01, chịu tải 5.000 người dùng đồng thời.",
        createdAt: -58,
        members: [["my", "PM", "BA"], ["dinh", "MEMBER", "BACKEND"], ["huy", "MEMBER", "BACKEND"], ["han", "MEMBER", "FRONTEND"],
            ["phuong", "MEMBER", "DESIGN"], ["linh", "MEMBER", "QA"]],
    },
    kho: {
        name: "Hệ thống quản lý kho GreenMart (WMS)",
        description:
            "Quản lý kho tổng Bình Dương của chuỗi GreenMart: nhập, xuất theo FEFO, kiểm kê bằng máy quét mã vạch chạy ngoại tuyến. " +
            "Chạy thử tại kho từ giữa tháng 12.",
        createdAt: -47,
        members: [["giang", "PM", "BACKEND"], ["bao", "MEMBER", "BACKEND"], ["khoa", "MEMBER", "FRONTEND"], ["my", "MEMBER", "FRONTEND"],
            ["ducanh", "MEMBER", "BA"], ["linh", "MEMBER", "QA"], ["son", "VIEWER", "CLIENT"]],
    },
    phongkham: {
        name: "Website đặt lịch khám – Phòng khám An Tâm",
        description: "Website cho bệnh nhân đặt lịch khám online theo chuyên khoa, bác sĩ và khung giờ; nhắc lịch bằng SMS.",
        createdAt: -37,
        members: [["ducanh", "PM", "BA"], ["giang", "MEMBER", "BACKEND"], ["han", "MEMBER", "FRONTEND"], ["phuong", "MEMBER", "DESIGN"], ["tam", "MEMBER", "QA"]],
    },
    devops: {
        name: "Nội bộ: Chuẩn hoá CI/CD & giám sát hệ thống",
        description: "Pipeline CI/CD chuẩn cho mọi dự án, giám sát và cảnh báo máy chủ staging/production, tối ưu chi phí cloud.",
        createdAt: -42,
        members: [["bao", "PM", "BACKEND"], ["giang", "MEMBER", "BACKEND"], ["dinh", "MEMBER", "BACKEND"], ["huy", "MEMBER", "BACKEND"]],
    },
    techday: {
        name: "Landing page sự kiện Tech Day 2026",
        description: "Trang giới thiệu và đăng ký cho sự kiện Tech Day 2026 của công ty. Đã hoàn thành, lưu trữ.",
        createdAt: -75, status: "archived",
        members: [["phuong", "PM", "DESIGN"], ["han", "MEMBER", "FRONTEND"], ["my", "MEMBER", "BA"]],
    },
};

/* ------------------------------------------------------------- meetings */

/**
 * phase: completed (biên bản đã duyệt, đề xuất đã duyệt thành task/quyết định),
 * pending_review (biên bản chờ duyệt, đề xuất chờ duyệt), draft (biên bản nháp),
 * scheduled (sắp tới). host = chủ trì; sec = thư ký, người ghi transcript.
 * task: { seq: câu nguồn, title, who, due: ngày so với hôm nay, pri, status, raw, desc, conf }
 */
const MEETINGS = [
    /* ------------------------------ SaoPay */
    {
        key: "s1", project: "saopay", phase: "completed", title: "Kick-off dự án Ví điện tử SaoPay",
        description: "Khởi động dự án, thống nhất phạm vi MVP, công nghệ và kế hoạch sprint.",
        source: "in_person", start: [-84, 9, 0], minutes: 120, host: "admin", sec: "dinh",
        people: ["lan", "giang", "huy", "khoa", "phuong"],
        agenda: [["Giới thiệu dự án và đội ngũ", 15], ["Phạm vi MVP", 40], ["Kiến trúc và công nghệ", 40], ["Kế hoạch sprint", 25]],
        lines: [
            ["admin", "Chào chị Lan và cả nhóm. Hôm nay chính thức khởi động dự án ví điện tử SaoPay, anh Định làm PM."],
            ["lan", "Bên chị cần bản MVP gồm nạp tiền, chuyển tiền và thanh toán hoá đơn, kịp lên store đầu tháng Một."],
            ["dinh", "Team đề xuất chia bảy sprint, mỗi sprint hai tuần, cuối mỗi sprint demo cho chị."],
            ["giang", "Backend em đề xuất NestJS theo microservice, cơ sở dữ liệu PostgreSQL, giao dịch ghi sổ kép để dễ đối soát."],
            ["khoa", "App làm bằng Flutter để ra được cả Android và iOS cùng lúc."],
            ["admin", "Đồng ý, chốt Flutter cho ứng dụng di động, NestJS và PostgreSQL cho backend."],
            ["dinh", "Giang thiết kế kiến trúc tổng thể và sơ đồ cơ sở dữ liệu trong tuần đầu. Phương vẽ wireframe ba luồng chính."],
            ["huy", "Em dựng repository và pipeline CI trong ba ngày tới."],
            ["lan", "Về eKYC thì bên chị đã ký với đối tác, team tích hợp ở Sprint 3 nhé."],
            ["dinh", "Ghi nhận. Hạn mức giao dịch theo ngày chị gửi giúp team sau nhé."],
        ],
        summary:
            "Khởi động dự án ví điện tử SaoPay. MVP gồm nạp tiền, chuyển tiền, thanh toán hoá đơn; chia 7 sprint × 2 tuần, " +
            "lên store đầu tháng 1. Chốt Flutter cho ứng dụng di động, NestJS + PostgreSQL (ghi sổ kép) cho backend; tích hợp eKYC ở Sprint 3.",
        issues: ["Khách hàng chưa gửi hạn mức giao dịch theo ngày"],
        tasks: [
            { seq: 7, title: "Thiết kế kiến trúc tổng thể và sơ đồ cơ sở dữ liệu", who: "giang", due: -77, pri: "high", status: "done", raw: "trong tuần đầu", conf: 0.94 },
            { seq: 7, title: "Vẽ wireframe ba luồng nạp tiền, chuyển tiền, thanh toán hoá đơn", who: "phuong", due: -76, pri: "medium", status: "done", conf: 0.91 },
            { seq: 8, title: "Dựng repository và pipeline CI cho backend và app", who: "huy", due: -81, pri: "medium", status: "done", raw: "ba ngày tới", conf: 0.9 },
        ],
        decisions: [
            { seq: 6, title: "Chốt Flutter cho ứng dụng di động, NestJS + PostgreSQL cho backend" },
            { seq: 3, title: "Chia dự án thành 7 sprint, mỗi sprint 2 tuần, demo cuối mỗi sprint" },
        ],
    },
    {
        key: "s2", project: "saopay", phase: "completed", title: "Review thiết kế UI luồng nạp tiền & chuyển tiền",
        description: "Rà soát thiết kế giao diện hai luồng chính cùng khách hàng.",
        source: "meet", start: [-65, 14, 0], minutes: 60, host: "dinh", sec: "my", people: ["phuong", "khoa", "lan"],
        lines: [
            ["dinh", "Hôm nay mình review thiết kế luồng nạp tiền và chuyển tiền. Phương trình bày nhé."],
            ["phuong", "Luồng chuyển tiền có bốn bước: chọn người nhận, nhập số tiền, xác nhận và nhập mã PIN."],
            ["lan", "Bước xác nhận cần hiện rõ phí giao dịch và tên người nhận để tránh chuyển nhầm."],
            ["phuong", "Dạ, em sẽ thêm khối thông tin người nhận và phí ngay phía trên nút xác nhận."],
            ["khoa", "Màn nhập số tiền nên có các mức gợi ý như một trăm nghìn, năm trăm nghìn để bấm nhanh."],
            ["dinh", "Đồng ý. Phương cập nhật thiết kế trong tuần này, Khoa dựng màn nhập số tiền có mức gợi ý."],
            ["my", "Em viết lại đặc tả luồng chuyển tiền theo góp ý hôm nay rồi gửi chị Lan duyệt."],
            ["lan", "Chuyển tiền trên năm triệu thì bắt buộc xác thực OTP nhé."],
            ["dinh", "Chốt: giao dịch trên năm triệu đồng phải xác thực thêm OTP."],
        ],
        summary:
            "Review thiết kế luồng nạp tiền và chuyển tiền 4 bước. Khách hàng yêu cầu hiện rõ phí và tên người nhận ở bước xác nhận; " +
            "thêm các mức tiền gợi ý. Chốt giao dịch trên 5 triệu đồng bắt buộc xác thực OTP.",
        issues: ["Chưa chốt hạn mức chuyển tiền tối đa mỗi ngày"],
        tasks: [
            { seq: 4, title: "Cập nhật thiết kế bước xác nhận: hiện phí và tên người nhận", who: "phuong", due: -61, pri: "high", status: "done", raw: "trong tuần này", conf: 0.93 },
            { seq: 6, title: "Dựng màn nhập số tiền có mức gợi ý", who: "khoa", due: -55, pri: "medium", status: "done", conf: 0.88 },
            { seq: 7, title: "Cập nhật đặc tả luồng chuyển tiền và gửi khách hàng duyệt", who: "my", due: -60, pri: "medium", status: "done", conf: 0.9 },
        ],
        decisions: [{ seq: 9, title: "Giao dịch chuyển tiền trên 5 triệu đồng bắt buộc xác thực OTP" }],
    },
    {
        key: "s3", project: "saopay", phase: "completed", title: "Sprint Review – Sprint 4",
        description: "Demo eKYC và thanh toán hoá đơn điện cho khách hàng.",
        source: "meet", start: [-28, 15, 0], minutes: 60, host: "dinh", sec: "my", people: ["lan", "giang", "huy", "khoa", "tam"],
        lines: [
            ["dinh", "Chào chị Lan, team tổng kết Sprint 4. Mục tiêu sprint là tích hợp eKYC và thanh toán hoá đơn điện."],
            ["huy", "eKYC đã chạy trên staging, tỉ lệ nhận diện căn cước đạt khoảng chín mươi sáu phần trăm."],
            ["khoa", "Màn chụp căn cước trên một số máy Android đời cũ bị mờ, em đang thêm khung căn và hướng dẫn."],
            ["tam", "Thanh toán hoá đơn điện còn hai lỗi mức trung bình, không có lỗi nghiêm trọng."],
            ["lan", "Bên chị muốn thêm thanh toán hoá đơn nước vào bản MVP luôn được không?"],
            ["dinh", "Được chị. Team đưa hoá đơn nước vào Sprint 5, đổi lại lùi tính năng tích điểm sang sau MVP."],
            ["lan", "Đồng ý, tích điểm để giai đoạn hai."],
            ["dinh", "Khoa xử lý ảnh mờ trên Android trước cuối tuần sau. Giang làm API thanh toán hoá đơn nước."],
            ["tam", "Em viết bộ test tự động cho luồng eKYC trong sprint này."],
        ],
        summary:
            "Sprint 4 hoàn thành tích hợp eKYC trên staging (nhận diện ~96%) và thanh toán hoá đơn điện (còn 2 lỗi mức trung bình). " +
            "Khách hàng bổ sung thanh toán hoá đơn nước vào MVP; tính năng tích điểm chuyển sang giai đoạn 2.",
        issues: ["Ảnh chụp căn cước bị mờ trên một số máy Android đời cũ"],
        tasks: [
            { seq: 8, title: "Khắc phục ảnh chụp căn cước bị mờ trên Android đời cũ", who: "khoa", due: -19, pri: "high", status: "done", raw: "trước cuối tuần sau", conf: 0.92 },
            { seq: 8, title: "Xây dựng API thanh toán hoá đơn nước", who: "giang", due: -16, pri: "high", status: "done", conf: 0.9 },
            { seq: 9, title: "Viết bộ test tự động cho luồng eKYC", who: "tam", due: -15, pri: "medium", status: "done", raw: "trong sprint này", conf: 0.87 },
        ],
        decisions: [{ seq: 6, title: "Đưa thanh toán hoá đơn nước vào MVP; tính năng tích điểm chuyển sang giai đoạn 2" }],
        rejected: [{ seq: 2, title: "Tối ưu tỉ lệ nhận diện eKYC lên 99%", reason: "Tỉ lệ 96% đã đạt yêu cầu hợp đồng, không phát sinh việc." }],
    },
    {
        key: "s4", project: "saopay", phase: "completed", title: "Họp xử lý sự cố: giao dịch bị trừ tiền hai lần",
        description: "Phân tích nguyên nhân và chốt hướng xử lý sự cố trên môi trường UAT.",
        source: "in_person", start: [-16, 10, 0], minutes: 45, host: "dinh", sec: "my", people: ["admin", "giang", "huy", "tam"],
        lines: [
            ["dinh", "Tối qua có ba khách hàng trên môi trường UAT bị trừ tiền hai lần khi bấm thanh toán liên tục. Mình tìm nguyên nhân và chốt cách xử lý."],
            ["giang", "Nguyên nhân là app gửi lại yêu cầu khi mạng chậm, API thanh toán chưa chống trùng nên ghi hai giao dịch."],
            ["huy", "Em đề xuất mỗi yêu cầu thanh toán mang một khoá idempotency, server gặp khoá trùng thì trả lại kết quả cũ."],
            ["admin", "Đồng ý. Sự cố liên quan đến tiền thì phải có cảnh báo ngay, không đợi khách báo."],
            ["dinh", "Chốt dùng khoá idempotency cho mọi API thanh toán. Giang làm phía server, hạn thứ Sáu tuần này."],
            ["huy", "Em thêm cảnh báo Telegram khi một tài khoản có hai giao dịch giống nhau trong một phút."],
            ["tam", "Em viết kịch bản bấm liên tục và mất mạng giữa chừng, chạy hồi quy toàn bộ luồng thanh toán."],
            ["my", "Em soạn thông báo gửi chị Lan và quy trình hoàn tiền cho ba khách hàng bị ảnh hưởng."],
        ],
        summary:
            "Sự cố trừ tiền hai lần trên UAT do app gửi lại yêu cầu khi mạng chậm và API thanh toán chưa chống trùng. " +
            "Chốt dùng khoá idempotency cho mọi API thanh toán, thêm cảnh báo giao dịch trùng, kiểm thử hồi quy và hoàn tiền cho 3 khách hàng bị ảnh hưởng.",
        issues: ["Cần rà soát các API khác có ghi tiền (nạp tiền, hoàn tiền) xem có cùng lỗi không"],
        tasks: [
            { seq: 5, title: "Thêm khoá idempotency cho các API thanh toán", who: "giang", due: -14, pri: "urgent", status: "done", raw: "thứ Sáu tuần này", conf: 0.95 },
            { seq: 6, title: "Cảnh báo Telegram khi có giao dịch trùng trong 1 phút", who: "huy", due: -12, pri: "high", status: "done", conf: 0.9 },
            { seq: 7, title: "Kiểm thử hồi quy toàn bộ luồng thanh toán (bấm liên tục, mất mạng)", who: "tam", due: -2, pri: "high", status: "in_progress", conf: 0.88 },
            { seq: 8, title: "Soạn thông báo sự cố và quy trình hoàn tiền cho khách hàng", who: "my", due: -15, pri: "high", status: "done", conf: 0.91 },
        ],
        decisions: [{ seq: 5, title: "Mọi API thanh toán bắt buộc dùng khoá idempotency" }],
    },
    {
        key: "s5", project: "saopay", phase: "completed", title: "Sprint Review – Sprint 5 & phản hồi UAT",
        description: "Demo hoá đơn nước, bản sửa lỗi trừ tiền hai lần và tổng hợp phản hồi UAT.",
        source: "meet", start: [-14, 15, 0], minutes: 60, host: "dinh", sec: "my", people: ["lan", "giang", "huy", "khoa", "han", "tam"],
        lines: [
            ["dinh", "Chào chị Lan, hôm nay team demo Sprint 5 gồm thanh toán hoá đơn nước và bản sửa lỗi trừ tiền hai lần."],
            ["giang", "Khoá idempotency đã áp dụng cho toàn bộ API thanh toán, test bấm liên tục hai trăm lần không còn giao dịch trùng."],
            ["lan", "Tốt. Đợt UAT vừa rồi nhân viên bên chị phản ánh màn lịch sử giao dịch tải chậm."],
            ["han", "Màn lịch sử đang tải toàn bộ giao dịch một lần. Em chuyển sang phân trang và tải dần khi cuộn."],
            ["khoa", "Bản iOS đã lên TestFlight, còn chờ hồ sơ xin quyền camera cho eKYC."],
            ["lan", "Chị cần bản Release Candidate trước ngày hai mươi để trình ban giám đốc."],
            ["dinh", "Team cam kết bản RC trước ngày hai mươi. Hân làm phân trang lịch sử giao dịch, Khoa hoàn thiện hồ sơ App Store."],
            ["tam", "Em chạy lại toàn bộ test hồi quy trên bản RC."],
            ["dinh", "Tính năng chia hoá đơn nhóm chưa đủ thời gian, team đề xuất để sau ra mắt."],
            ["lan", "Ừ, để sau ra mắt."],
        ],
        summary:
            "Demo Sprint 5: thanh toán hoá đơn nước; lỗi trừ tiền hai lần đã khắc phục bằng khoá idempotency (test 200 lần không trùng). " +
            "UAT phản ánh màn lịch sử giao dịch tải chậm. Cam kết bản Release Candidate trước ngày 20; tính năng chia hoá đơn nhóm để sau ra mắt.",
        issues: ["Ứng dụng iOS còn chờ hồ sơ xin quyền camera cho eKYC"],
        tasks: [
            { key: "rc_paging", seq: 4, title: "Phân trang và tải dần màn lịch sử giao dịch", who: "han", due: 2, pri: "high", status: "in_progress", conf: 0.92 },
            { key: "rc_appstore", seq: 7, title: "Hoàn thiện hồ sơ xét duyệt App Store (quyền camera)", who: "khoa", due: -3, pri: "high", status: "blocked", conf: 0.89,
                desc: "Chờ khách hàng cấp quyền tài khoản Apple Developer của doanh nghiệp." },
            { key: "rc_regression", seq: 8, title: "Chạy test hồi quy toàn bộ trên bản Release Candidate", who: "tam", due: 8, pri: "high", status: "todo", conf: 0.86 },
            { key: "rc_build", seq: 7, title: "Đóng gói và bàn giao bản Release Candidate", who: "dinh", due: 10, pri: "urgent", status: "todo", raw: "trước ngày hai mươi", conf: 0.9 },
        ],
        decisions: [
            { seq: 7, title: "Bàn giao bản Release Candidate trước ngày 20" },
            { seq: 9, title: "Tính năng chia hoá đơn nhóm để sau ra mắt" },
        ],
        rejected: [{ seq: 1, title: "Nâng cấp gói máy chủ staging", reason: "Đã nằm trong kế hoạch của dự án CI/CD nội bộ." }],
    },
    {
        key: "s6", project: "saopay", phase: "pending_review", title: "Rà soát bảo mật trước khi đưa app lên store",
        description: "Xem kết quả quét bảo mật ứng dụng và API, chốt việc cần làm trước bản RC.",
        source: "meet", start: [-6, 14, 0], minutes: 60, host: "dinh", sec: "my", people: ["giang", "huy", "khoa", "tam"],
        lines: [
            ["dinh", "Hôm nay rà soát bảo mật trước khi đưa app lên store. Huy trình bày kết quả quét nhé."],
            ["huy", "Công cụ quét phát hiện token đăng nhập đang lưu trong bộ nhớ thường của app, chưa mã hoá."],
            ["khoa", "Em chuyển sang lưu bằng Keychain trên iOS và Keystore trên Android."],
            ["giang", "Phía server, API đổi mật khẩu chưa giới hạn số lần thử, dễ bị dò mật khẩu."],
            ["dinh", "Giang thêm giới hạn năm lần thử mỗi mười lăm phút, hạn thứ Tư tuần sau. Khoa làm phần lưu token trước thứ Sáu tuần sau."],
            ["tam", "Em đề xuất thuê đơn vị bên ngoài kiểm thử xâm nhập trước khi ra mắt."],
            ["dinh", "Việc này cần hỏi chị Lan về ngân sách, mình ghi lại là vấn đề còn mở."],
            ["huy", "Em bật thêm SSL pinning cho app để chống nghe lén."],
            ["dinh", "Đồng ý bật SSL pinning từ bản Release Candidate."],
        ],
        summary:
            "Rà soát bảo mật trước khi lên store: token đăng nhập lưu chưa mã hoá trên app; API đổi mật khẩu chưa giới hạn số lần thử. " +
            "Thống nhất lưu token bằng Keychain/Keystore, giới hạn 5 lần thử mỗi 15 phút và bật SSL pinning từ bản RC.",
        issues: ["Có thuê đơn vị ngoài kiểm thử xâm nhập trước khi ra mắt không (chờ khách hàng duyệt ngân sách)"],
        tasks: [
            { seq: 3, title: "Lưu token đăng nhập bằng Keychain/Keystore", who: "khoa", due: 2, pri: "high", raw: "trước thứ Sáu tuần sau", conf: 0.93 },
            { seq: 5, title: "Giới hạn 5 lần thử mỗi 15 phút cho API đổi mật khẩu", who: "giang", due: 0, pri: "high", raw: "thứ Tư tuần sau", conf: 0.9 },
            { seq: 8, title: "Bật SSL pinning cho ứng dụng", who: "huy", pri: "medium", raw: "từ bản Release Candidate", conf: 0.78 },
        ],
        decisions: [{ seq: 9, title: "Bật SSL pinning từ bản Release Candidate" }],
    },
    {
        key: "s7", project: "saopay", phase: "draft", title: "Daily standup SaoPay",
        description: "Cập nhật nhanh tiến độ hằng ngày.",
        source: "in_person", start: [-1, 9, 0], minutes: 15, host: "dinh", sec: "dinh", people: ["han", "khoa", "tam", "giang"],
        lines: [
            ["dinh", "Bắt đầu standup, mọi người cập nhật nhanh nhé."],
            ["han", "Hôm qua em xong phân trang phía API, hôm nay ghép vào màn lịch sử. Không vướng gì."],
            ["khoa", "Em vẫn chờ tài khoản Apple Developer bên khách hàng nên hồ sơ iOS đang treo."],
            ["dinh", "Anh sẽ nhắc chị Lan gửi tài khoản trong hôm nay."],
            ["tam", "Test hồi quy luồng thanh toán còn mười hai kịch bản, dự kiến xong ngày mai."],
            ["giang", "Em bắt đầu làm giới hạn số lần thử cho API đổi mật khẩu."],
        ],
        summary:
            "Standup: phân trang lịch sử giao dịch đang ghép giao diện; hồ sơ App Store chờ tài khoản Apple Developer của khách hàng; " +
            "test hồi quy thanh toán còn 12 kịch bản.",
        issues: ["Khách hàng chưa cấp tài khoản Apple Developer"],
        tasks: [{ seq: 4, title: "Nhắc khách hàng cấp tài khoản Apple Developer", who: "dinh", due: -1, pri: "high", raw: "trong hôm nay", conf: 0.85 }],
        decisions: [],
    },
    {
        key: "s8", project: "saopay", phase: "scheduled", title: "Sprint Review – Sprint 6 với SaoPay",
        description: "Demo Sprint 6 cho khách hàng, kết quả rà soát bảo mật, kế hoạch bàn giao bản RC.",
        source: "meet", start: [1, 9, 30], minutes: 60, host: "dinh", sec: "my", people: ["lan", "giang", "han", "khoa", "tam"],
        agenda: [["Demo phân trang lịch sử giao dịch", 15], ["Kết quả rà soát bảo mật", 20], ["Tiến độ hồ sơ App Store", 10], ["Kế hoạch bàn giao bản RC", 15]],
    },
    {
        key: "s9", project: "saopay", phase: "scheduled", title: "Sprint Planning – Sprint 7 (Release)",
        description: "Lập kế hoạch sprint cuối trước khi phát hành lên store.",
        source: "in_person", start: [2, 14, 0], minutes: 90, host: "dinh", sec: "my", people: ["giang", "huy", "han", "khoa", "tam", "phuong"],
        agenda: [["Rà soát backlog còn lại", 30], ["Ước lượng việc bảo mật và tối ưu", 30], ["Chốt checklist phát hành", 30]],
    },

    /* ------------------------------ Cổng tuyển sinh */
    {
        key: "t1", project: "tuyensinh", phase: "completed", title: "Kick-off cổng tuyển sinh với Phòng Đào tạo",
        description: "Khởi động dự án, chốt quy mô, kiến trúc và kế hoạch kiểm thử.",
        source: "in_person", start: [-56, 9, 0], minutes: 90, host: "my", sec: "linh", people: ["dinh", "huy", "han", "phuong"],
        lines: [
            ["my", "Chào mọi người. Dự án cổng tuyển sinh trực tuyến cho Đại học Hồng Lĩnh, mở đăng ký từ mười lăm tháng Một, dự kiến ba mươi nghìn thí sinh."],
            ["huy", "Ba mươi nghìn thí sinh dồn vào vài ngày cuối thì phải thiết kế chịu tải ngay từ đầu."],
            ["dinh", "Em đề xuất tách dịch vụ nộp hồ sơ và dịch vụ thanh toán lệ phí, nối với nhau qua hàng đợi."],
            ["phuong", "Thí sinh chủ yếu dùng điện thoại nên em thiết kế ưu tiên mobile."],
            ["my", "Đồng ý. Chốt tách hai dịch vụ qua hàng đợi, giao diện ưu tiên điện thoại."],
            ["han", "Phần tải ảnh học bạ em đề xuất nén ảnh ngay trên trình duyệt trước khi gửi."],
            ["my", "Hay đấy. Phương thiết kế màn đăng ký trong hai tuần, Định viết tài liệu kiến trúc trong tuần này."],
            ["linh", "Em lập kế hoạch kiểm thử, có cả kiểm thử tải."],
        ],
        summary:
            "Khởi động cổng tuyển sinh trực tuyến ĐH Hồng Lĩnh: mở đăng ký 15/01, dự kiến 30.000 thí sinh. " +
            "Chốt tách dịch vụ nộp hồ sơ và thanh toán lệ phí qua hàng đợi; giao diện ưu tiên điện thoại; nén ảnh học bạ trên trình duyệt.",
        issues: ["Phòng Đào tạo chưa chốt danh sách ngành và chỉ tiêu"],
        tasks: [
            { seq: 7, title: "Thiết kế giao diện màn đăng ký ưu tiên điện thoại", who: "phuong", due: -42, pri: "high", status: "done", raw: "trong hai tuần", conf: 0.92 },
            { seq: 7, title: "Viết tài liệu kiến trúc cổng tuyển sinh", who: "dinh", due: -51, pri: "medium", status: "done", raw: "trong tuần này", conf: 0.9 },
            { seq: 8, title: "Lập kế hoạch kiểm thử, gồm kiểm thử tải", who: "linh", due: -45, pri: "medium", status: "done", conf: 0.88 },
            { seq: 6, title: "Nén ảnh học bạ trên trình duyệt trước khi tải lên", who: "han", due: -30, pri: "medium", status: "done", conf: 0.83 },
        ],
        decisions: [
            { seq: 5, title: "Tách dịch vụ nộp hồ sơ và thanh toán lệ phí, nối qua hàng đợi" },
            { seq: 5, title: "Giao diện cổng tuyển sinh ưu tiên điện thoại" },
        ],
    },
    {
        key: "t2", project: "tuyensinh", phase: "completed", title: "Review luồng nộp hồ sơ & thanh toán lệ phí",
        description: "Demo luồng nộp hồ sơ 5 bước và thanh toán lệ phí bằng QR.",
        source: "meet", start: [-30, 14, 0], minutes: 60, host: "my", sec: "linh", people: ["han", "huy", "phuong", "dinh"],
        lines: [
            ["my", "Hôm nay review luồng nộp hồ sơ và thanh toán lệ phí. Hân demo nhé."],
            ["han", "Thí sinh điền năm bước, mỗi bước tự lưu nháp nên mất mạng không mất dữ liệu."],
            ["huy", "Thanh toán lệ phí hỗ trợ chuyển khoản qua mã QR, đối soát tự động mười lăm phút một lần."],
            ["phuong", "Bước tải học bạ nên có ảnh mẫu để thí sinh chụp cho đúng."],
            ["my", "Đồng ý thêm ảnh mẫu. Lệ phí mỗi nguyện vọng là ba mươi nghìn đồng theo quy định của trường."],
            ["dinh", "Em đề xuất gửi email xác nhận kèm mã hồ sơ ngay sau khi thanh toán thành công."],
            ["my", "Chốt gửi email xác nhận có mã hồ sơ. Định làm phần email, Phương bổ sung ảnh mẫu."],
            ["linh", "Em thấy chưa có màn để thí sinh tra cứu trạng thái hồ sơ."],
            ["my", "Đúng rồi, Hân làm thêm màn tra cứu trạng thái hồ sơ."],
        ],
        summary:
            "Review luồng nộp hồ sơ 5 bước (tự lưu nháp) và thanh toán lệ phí 30.000 đ/nguyện vọng qua mã QR, đối soát tự động 15 phút/lần. " +
            "Bổ sung ảnh mẫu khi tải học bạ, email xác nhận kèm mã hồ sơ và màn tra cứu trạng thái hồ sơ.",
        issues: ["Chưa rõ có hoàn lệ phí khi thí sinh rút hồ sơ không"],
        tasks: [
            { seq: 7, title: "Gửi email xác nhận kèm mã hồ sơ sau khi thanh toán", who: "dinh", due: -20, pri: "medium", status: "done", conf: 0.91 },
            { seq: 7, title: "Bổ sung ảnh mẫu ở bước tải học bạ", who: "phuong", due: -25, pri: "low", status: "done", conf: 0.87 },
            { seq: 9, title: "Làm màn tra cứu trạng thái hồ sơ", who: "han", due: -12, pri: "medium", status: "done", conf: 0.89 },
        ],
        decisions: [
            { seq: 3, title: "Thanh toán lệ phí qua mã QR, đối soát tự động 15 phút/lần" },
            { seq: 7, title: "Gửi email xác nhận kèm mã hồ sơ ngay sau khi thanh toán" },
        ],
    },
    {
        key: "t3", project: "tuyensinh", phase: "completed", title: "Sprint Review – Sprint 3 cổng tuyển sinh",
        description: "Tổng kết chất lượng Sprint 3 và kết quả kiểm thử tải lần 1.",
        source: "in_person", start: [-9, 15, 0], minutes: 45, host: "my", sec: "linh", people: ["han", "huy", "dinh"],
        lines: [
            ["my", "Tổng kết Sprint 3 cổng tuyển sinh. Linh báo cáo chất lượng trước nhé."],
            ["linh", "Sprint này đóng hai mươi ba lỗi, còn năm lỗi mức thấp. Kiểm thử tải mới chịu được hai nghìn người dùng đồng thời."],
            ["huy", "Nút thắt nằm ở truy vấn danh sách ngành, em thêm bộ nhớ đệm Redis."],
            ["my", "Mục tiêu là năm nghìn người dùng đồng thời trước đợt cao điểm. Huy làm bộ nhớ đệm trong tuần sau."],
            ["dinh", "Em thêm chỉ mục cho bảng hồ sơ theo số căn cước, truy vấn hiện đang quét toàn bảng."],
            ["han", "Màn tra cứu hồ sơ xong rồi, em đang làm thông báo đẩy khi hồ sơ đổi trạng thái."],
            ["my", "Chốt mục tiêu chịu tải năm nghìn người dùng đồng thời trước ngày mười lăm tháng Một."],
        ],
        summary:
            "Sprint 3 đóng 23 lỗi, còn 5 lỗi mức thấp. Kiểm thử tải lần 1 đạt 2.000 người dùng đồng thời; nút thắt ở truy vấn danh sách ngành " +
            "và bảng hồ sơ chưa có chỉ mục. Mục tiêu 5.000 người dùng đồng thời trước 15/01.",
        issues: ["Còn 5 lỗi mức thấp tồn đọng"],
        tasks: [
            { seq: 4, title: "Thêm bộ nhớ đệm Redis cho truy vấn danh sách ngành", who: "huy", due: -3, pri: "high", status: "done", raw: "trong tuần sau", conf: 0.92 },
            { seq: 5, title: "Thêm chỉ mục cho bảng hồ sơ theo số căn cước", who: "dinh", due: -6, pri: "medium", status: "done", conf: 0.88 },
            { seq: 6, title: "Thông báo đẩy khi hồ sơ đổi trạng thái", who: "han", due: 5, pri: "medium", status: "in_progress", conf: 0.84 },
        ],
        decisions: [{ seq: 7, title: "Mục tiêu chịu tải 5.000 người dùng đồng thời trước 15/01" }],
    },
    {
        key: "t4", project: "tuyensinh", phase: "pending_review", title: "Chuẩn bị cao điểm tuyển sinh: kiểm thử tải lần 2",
        description: "Xem kết quả kiểm thử tải lần 2 và chốt cấu hình hạ tầng.",
        source: "in_person", start: [-2, 10, 0], minutes: 45, host: "my", sec: "linh", people: ["huy", "dinh"],
        lines: [
            ["linh", "Kiểm thử tải lần hai đạt bốn nghìn hai trăm người dùng đồng thời, thời gian phản hồi trung bình một phẩy hai giây."],
            ["huy", "Sau khi có bộ nhớ đệm thì cơ sở dữ liệu không còn là nút thắt, giờ máy chủ ứng dụng đang quá tải CPU."],
            ["dinh", "Em đề xuất bật tự động mở rộng thêm tối đa hai máy chủ ứng dụng khi CPU vượt bảy mươi phần trăm."],
            ["my", "Đồng ý. Định cấu hình tự động mở rộng trước thứ Hai, Linh chạy lại kiểm thử tải sau đó."],
            ["linh", "Em chạy lần ba với kịch bản năm nghìn người dùng, có cả thanh toán."],
            ["my", "Chuyện hoàn lệ phí khi rút hồ sơ thì chị đã hỏi trường, đang chờ trả lời."],
        ],
        summary:
            "Kiểm thử tải lần 2 đạt 4.200 người dùng đồng thời (phản hồi trung bình 1,2 giây); nút thắt chuyển sang CPU máy chủ ứng dụng. " +
            "Thống nhất bật tự động mở rộng khi CPU vượt 70% rồi kiểm thử lần 3 với 5.000 người dùng có thanh toán.",
        issues: ["Chờ trường trả lời về hoàn lệ phí khi thí sinh rút hồ sơ"],
        tasks: [
            { seq: 4, title: "Cấu hình tự động mở rộng máy chủ ứng dụng khi CPU vượt 70%", who: "dinh", due: 5, pri: "high", raw: "trước thứ Hai", conf: 0.91 },
            { seq: 5, title: "Kiểm thử tải lần 3 với 5.000 người dùng (có thanh toán)", who: "linh", pri: "high", raw: "sau khi cấu hình tự động mở rộng", conf: 0.86 },
        ],
        decisions: [{ seq: 3, title: "Bật tự động mở rộng máy chủ ứng dụng khi CPU vượt 70%" }],
    },
    {
        key: "t5", project: "tuyensinh", phase: "scheduled", title: "Nghiệm thu giai đoạn 1 với Phòng Đào tạo",
        description: "Trình diễn và nghiệm thu các chức năng giai đoạn 1 trước khi mở đăng ký.",
        source: "in_person", start: [2, 9, 0], minutes: 90, host: "my", sec: "linh", people: ["dinh", "huy", "han", "phuong"],
        agenda: [["Trình diễn luồng nộp hồ sơ và thanh toán", 30], ["Báo cáo kiểm thử tải", 20], ["Ký biên bản nghiệm thu", 20], ["Kế hoạch trực cao điểm", 20]],
    },

    /* ------------------------------ Kho GreenMart */
    {
        key: "k1", project: "kho", phase: "completed", title: "Khảo sát nghiệp vụ kho tại GreenMart",
        description: "Khảo sát quy trình nhập, xuất, kiểm kê tại kho tổng Bình Dương.",
        source: "in_person", start: [-44, 8, 30], minutes: 120, host: "giang", sec: "ducanh", people: ["son", "bao", "khoa", "linh", "my"],
        lines: [
            ["son", "Kho tổng ở Bình Dương đang quản lý bằng Excel, mỗi ngày nhập xuất khoảng ba nghìn mã hàng."],
            ["ducanh", "Anh cho em hỏi, hàng tươi sống có quản lý theo hạn sử dụng không ạ?"],
            ["son", "Có, hàng tươi phải xuất lô hết hạn trước, hiện nhân viên tự nhớ nên hay sót."],
            ["giang", "Vậy hệ thống cần gợi ý vị trí lấy hàng theo nguyên tắc hết hạn trước xuất trước."],
            ["bao", "Kho có phủ wifi hết không anh? Máy quét cầm tay cần kết nối liên tục."],
            ["son", "Khu kho lạnh sóng yếu, hay mất kết nối."],
            ["giang", "Vậy app quét phải chạy được khi mất mạng rồi đồng bộ lại sau."],
            ["ducanh", "Em viết tài liệu đặc tả nghiệp vụ nhập, xuất, kiểm kê trong hai tuần."],
            ["giang", "Chốt nguyên tắc xuất kho hết hạn trước xuất trước, app quét hỗ trợ chạy ngoại tuyến."],
        ],
        summary:
            "Khảo sát kho tổng Bình Dương: quản lý bằng Excel, ~3.000 mã hàng nhập xuất mỗi ngày; hàng tươi cần xuất theo hạn sử dụng; " +
            "khu kho lạnh sóng wifi yếu. Chốt xuất kho theo FEFO và ứng dụng quét mã vạch chạy được ngoại tuyến.",
        issues: ["Chưa có danh mục mã vạch chuẩn cho hàng tươi cân ký"],
        tasks: [
            { seq: 8, title: "Viết đặc tả nghiệp vụ nhập, xuất, kiểm kê kho", who: "ducanh", due: -31, pri: "high", status: "done", raw: "trong hai tuần", conf: 0.93 },
            { seq: 5, title: "Khảo sát sóng wifi khu kho lạnh và đề xuất thiết bị", who: "bao", due: -38, pri: "medium", status: "done", conf: 0.82 },
            { seq: 7, title: "Làm nguyên mẫu app quét mã vạch chạy ngoại tuyến", who: "khoa", due: -24, pri: "high", status: "done", conf: 0.88 },
        ],
        decisions: [
            { seq: 9, title: "Xuất kho theo nguyên tắc hết hạn trước xuất trước (FEFO)" },
            { seq: 9, title: "Ứng dụng quét mã vạch hỗ trợ chạy ngoại tuyến" },
        ],
    },
    {
        key: "k2", project: "kho", phase: "completed", title: "Chốt phương án quét mã vạch & đồng bộ tồn kho",
        description: "Thống nhất cách đồng bộ khi máy quét mất mạng và xử lý chênh lệch tồn kho.",
        source: "meet", start: [-21, 14, 0], minutes: 60, host: "giang", sec: "ducanh", people: ["bao", "khoa", "my", "linh"],
        lines: [
            ["giang", "Hôm nay chốt phương án đồng bộ tồn kho khi app quét mất mạng."],
            ["khoa", "Nguyên mẫu đã lưu được thao tác quét vào bộ nhớ máy, có mạng thì gửi lên theo đúng thứ tự."],
            ["bao", "Nếu hai máy cùng xuất một mã hàng khi đang ngoại tuyến thì tồn kho có thể bị âm."],
            ["giang", "Server ghi nhận cả hai, đánh dấu chênh lệch để thủ kho xử lý, không chặn thao tác ở kho."],
            ["my", "Em làm màn hình xử lý chênh lệch tồn kho cho thủ kho trên web."],
            ["ducanh", "Hàng tươi cân ký thì dùng mã vạch nhúng trọng lượng theo chuẩn của máy cân hiện có."],
            ["giang", "Đồng ý. Khoa hoàn thiện đồng bộ ngoại tuyến trong sprint này, Bảo dựng hàng đợi đồng bộ phía server."],
            ["linh", "Em viết kịch bản kiểm thử mất mạng và hai máy xuất trùng."],
        ],
        summary:
            "Chốt đồng bộ ngoại tuyến: app lưu thao tác quét và gửi lại theo thứ tự khi có mạng; server ghi nhận mọi thao tác, đánh dấu chênh lệch " +
            "để thủ kho xử lý thay vì chặn. Hàng cân ký dùng mã vạch nhúng trọng lượng.",
        issues: [],
        tasks: [
            { seq: 7, title: "Hoàn thiện đồng bộ ngoại tuyến cho app quét", who: "khoa", due: -8, pri: "high", status: "done", raw: "trong sprint này", conf: 0.91 },
            { seq: 7, title: "Dựng hàng đợi đồng bộ tồn kho phía server", who: "bao", due: -9, pri: "high", status: "done", conf: 0.9 },
            { seq: 5, title: "Màn hình xử lý chênh lệch tồn kho cho thủ kho", who: "my", due: 3, pri: "medium", status: "in_progress", conf: 0.87 },
            { seq: 8, title: "Kịch bản kiểm thử mất mạng và hai máy xuất trùng", who: "linh", due: -10, pri: "medium", status: "done", conf: 0.85 },
        ],
        decisions: [
            { seq: 4, title: "Đồng bộ ngoại tuyến: ghi nhận mọi thao tác, đánh dấu chênh lệch để thủ kho xử lý" },
            { seq: 6, title: "Hàng cân ký dùng mã vạch nhúng trọng lượng" },
        ],
    },
    {
        key: "k3", project: "kho", phase: "completed", title: "Sprint Review – Sprint 2 với GreenMart",
        description: "Demo nhập kho bằng máy quét và đồng bộ ngoại tuyến cho khách hàng.",
        source: "meet", start: [-8, 9, 0], minutes: 60, host: "giang", sec: "ducanh", people: ["son", "khoa", "bao", "my", "linh"],
        lines: [
            ["giang", "Chào anh Sơn, team demo Sprint 2: nhập kho bằng máy quét và đồng bộ ngoại tuyến."],
            ["khoa", "Thủ kho quét phiếu nhập, app tự gợi ý vị trí cất theo khu nhiệt độ."],
            ["son", "Tốt. Nhưng bên anh cần in tem vị trí cho kệ, hiện chưa có."],
            ["giang", "Team thêm chức năng in tem vị trí kệ vào Sprint 3."],
            ["linh", "Kiểm thử mất mạng ba mươi phút rồi đồng bộ lại, không mất thao tác nào."],
            ["son", "Anh muốn chạy thử thật ở kho Bình Dương từ giữa tháng Mười Hai."],
            ["giang", "Được anh. Chốt chạy thử tại kho Bình Dương từ ngày mười lăm, team cử người hỗ trợ tại chỗ tuần đầu."],
            ["ducanh", "Em soạn tài liệu hướng dẫn sử dụng cho thủ kho trước ngày chạy thử."],
        ],
        summary:
            "Demo Sprint 2: nhập kho bằng máy quét, gợi ý vị trí cất theo khu nhiệt độ; mất mạng 30 phút đồng bộ lại không mất thao tác. " +
            "Khách hàng cần in tem vị trí kệ. Chốt chạy thử tại kho Bình Dương từ 15/12, có người hỗ trợ tại chỗ tuần đầu.",
        issues: ["GreenMart chưa gửi danh sách tài khoản thủ kho"],
        tasks: [
            { seq: 4, title: "Chức năng in tem vị trí kệ", who: "khoa", due: 6, pri: "medium", status: "todo", conf: 0.88 },
            { key: "kho_doc", seq: 8, title: "Tài liệu hướng dẫn sử dụng cho thủ kho", who: "ducanh", due: 4, pri: "high", status: "in_progress", raw: "trước ngày chạy thử", conf: 0.9 },
            { key: "kho_env", seq: 7, title: "Chuẩn bị môi trường chạy thử tại kho Bình Dương", who: "bao", due: 5, pri: "high", status: "todo", conf: 0.86 },
        ],
        decisions: [{ seq: 7, title: "Chạy thử tại kho Bình Dương từ 15/12, có người hỗ trợ tại chỗ tuần đầu" }],
    },
    {
        key: "k4", project: "kho", phase: "scheduled", title: "Đào tạo thủ kho trước khi chạy thử",
        description: "Hướng dẫn thủ kho dùng máy quét, xử lý chênh lệch và in tem vị trí.",
        source: "in_person", start: [5, 8, 30], minutes: 120, host: "giang", sec: "ducanh", people: ["son", "khoa", "bao", "my"],
        agenda: [["Nhập kho bằng máy quét", 40], ["Xuất kho theo FEFO", 30], ["Xử lý chênh lệch tồn kho", 30], ["Hỏi đáp", 20]],
    },

    /* ------------------------------ Phòng khám */
    {
        key: "p1", project: "phongkham", phase: "completed", title: "Kick-off website đặt lịch khám An Tâm",
        description: "Khởi động dự án, thống nhất luồng đặt lịch và công nghệ.",
        source: "in_person", start: [-35, 9, 0], minutes: 60, host: "ducanh", sec: "tam", people: ["han", "giang", "phuong"],
        lines: [
            ["ducanh", "Phòng khám An Tâm muốn bệnh nhân đặt lịch khám online, chọn bác sĩ và khung giờ."],
            ["phuong", "Em đề xuất giao diện ba bước: chọn chuyên khoa, chọn bác sĩ và giờ khám, rồi xác nhận."],
            ["giang", "Lịch bác sĩ thay đổi theo ca, backend cần khoá khung giờ khi có người đang đặt để tránh trùng."],
            ["ducanh", "Đồng ý giữ chỗ trong năm phút. Phòng khám cũng muốn nhắc lịch bằng tin nhắn trước một ngày."],
            ["han", "Phần web em làm bằng Next.js để tối ưu SEO cho các trang chuyên khoa."],
            ["ducanh", "Chốt Next.js cho web. Phương thiết kế trong tuần, Giang thiết kế API lịch khám."],
            ["tam", "Em lập kế hoạch kiểm thử cho luồng đặt lịch."],
        ],
        summary:
            "Khởi động website đặt lịch khám cho Phòng khám An Tâm: đặt lịch 3 bước (chuyên khoa → bác sĩ, giờ → xác nhận), " +
            "giữ chỗ khung giờ 5 phút, nhắc lịch bằng tin nhắn trước 1 ngày. Chốt Next.js để tối ưu SEO.",
        issues: ["Chưa chọn nhà cung cấp SMS nhắc lịch"],
        tasks: [
            { seq: 6, title: "Thiết kế giao diện đặt lịch 3 bước", who: "phuong", due: -28, pri: "high", status: "done", raw: "trong tuần", conf: 0.92 },
            { seq: 6, title: "Thiết kế API lịch khám và khoá giữ chỗ", who: "giang", due: -25, pri: "high", status: "done", conf: 0.9 },
            { seq: 7, title: "Kế hoạch kiểm thử luồng đặt lịch", who: "tam", due: -27, pri: "medium", status: "done", conf: 0.86 },
        ],
        decisions: [
            { seq: 4, title: "Giữ chỗ khung giờ trong 5 phút khi bệnh nhân đang đặt" },
            { seq: 6, title: "Website đặt lịch dùng Next.js để tối ưu SEO" },
        ],
    },
    {
        key: "p2", project: "phongkham", phase: "completed", title: "Review giao diện đặt lịch khám",
        description: "Rà soát giao diện trên staging và góp ý của phòng khám.",
        source: "meet", start: [-14, 14, 0], minutes: 45, host: "ducanh", sec: "tam", people: ["han", "phuong", "giang"],
        lines: [
            ["han", "Luồng đặt lịch đã chạy trên staging, khung giờ trống hiển thị theo màu."],
            ["ducanh", "Phòng khám góp ý chữ hơi nhỏ với bệnh nhân lớn tuổi."],
            ["phuong", "Em tăng cỡ chữ tối thiểu lên mười sáu và tăng độ tương phản."],
            ["tam", "Em phát hiện đặt hai lịch cùng giờ từ hai trình duyệt vẫn lọt nếu bấm cùng lúc."],
            ["giang", "Em sửa bằng ràng buộc duy nhất trên khung giờ ở cơ sở dữ liệu."],
            ["ducanh", "Giang sửa lỗi trùng lịch trước thứ Sáu. Phương cập nhật cỡ chữ, Hân ghép giao diện mới."],
        ],
        summary:
            "Luồng đặt lịch chạy trên staging. Phòng khám góp ý chữ nhỏ với người lớn tuổi; phát hiện lỗi đặt trùng khung giờ khi bấm đồng thời. " +
            "Chốt cỡ chữ tối thiểu 16px, sửa lỗi trùng bằng ràng buộc duy nhất ở cơ sở dữ liệu.",
        issues: [],
        tasks: [
            { seq: 5, title: "Sửa lỗi đặt trùng khung giờ khi bấm đồng thời", who: "giang", due: -12, pri: "urgent", status: "done", raw: "trước thứ Sáu", conf: 0.94 },
            { seq: 3, title: "Tăng cỡ chữ tối thiểu 16px và độ tương phản", who: "phuong", due: -9, pri: "medium", status: "done", conf: 0.89 },
            { seq: 6, title: "Ghép giao diện mới cho luồng đặt lịch", who: "han", due: -1, pri: "medium", status: "in_progress", conf: 0.85 },
        ],
        decisions: [{ seq: 3, title: "Cỡ chữ tối thiểu 16px trên mọi màn hình dành cho bệnh nhân" }],
    },
    {
        key: "p3", project: "phongkham", phase: "draft", title: "Họp nội bộ: chọn nhà cung cấp SMS nhắc lịch",
        description: "So sánh báo giá và chọn nhà cung cấp SMS.",
        source: "in_person", start: [-5, 16, 0], minutes: 30, host: "ducanh", sec: "ducanh", people: ["giang", "tam"],
        lines: [
            ["ducanh", "Hai nhà cung cấp SMS đã báo giá: một bên tám trăm đồng mỗi tin, một bên sáu trăm năm mươi nhưng không có API trạng thái gửi."],
            ["giang", "Em nghiêng về bên có API trạng thái, để biết tin nào gửi lỗi mà gửi lại."],
            ["tam", "Nên có thêm lựa chọn nhắc qua Zalo vì nhiều bệnh nhân không đọc tin nhắn."],
            ["ducanh", "Chọn bên có API trạng thái. Giang tích hợp trong sprint tới, Zalo để tính sau."],
        ],
        summary: "So sánh hai nhà cung cấp SMS (800 đ/tin có API trạng thái và 650 đ/tin không có). Chọn bên có API trạng thái gửi; nhắc qua Zalo để tính sau.",
        issues: ["Có nhắc lịch qua Zalo không"],
        tasks: [{ seq: 4, title: "Tích hợp nhà cung cấp SMS có API trạng thái gửi", who: "giang", pri: "medium", raw: "trong sprint tới", conf: 0.84 }],
        decisions: [{ seq: 4, title: "Chọn nhà cung cấp SMS có API trạng thái gửi" }],
    },
    {
        key: "p4", project: "phongkham", phase: "scheduled", title: "Sprint Review – Sprint 3 với Phòng khám An Tâm",
        description: "Demo giao diện mới và nhắc lịch SMS.",
        source: "meet", start: [6, 15, 0], minutes: 60, host: "ducanh", sec: "tam", people: ["han", "giang", "phuong"],
        agenda: [["Demo giao diện đặt lịch mới", 25], ["Nhắc lịch bằng SMS", 20], ["Kế hoạch Sprint 4", 15]],
    },

    /* ------------------------------ DevOps nội bộ */
    {
        key: "d1", project: "devops", phase: "completed", title: "Chốt chuẩn CI/CD toàn công ty",
        description: "Thống nhất pipeline chuẩn và quy trình triển khai production.",
        source: "in_person", start: [-40, 15, 0], minutes: 60, host: "bao", sec: "huy", people: ["admin", "giang", "dinh"],
        lines: [
            ["bao", "Hiện mỗi dự án tự dựng pipeline riêng nên khó bảo trì. Em đề xuất một chuẩn chung."],
            ["admin", "Mục tiêu là dự án mới dựng xong pipeline trong một ngày."],
            ["bao", "Pipeline chuẩn gồm kiểm tra mã, chạy test, build Docker và tự triển khai staging khi merge."],
            ["giang", "Production nên có người duyệt thủ công trước khi triển khai."],
            ["bao", "Đồng ý, chốt triển khai production phải có duyệt thủ công."],
            ["dinh", "Em đóng góp mẫu pipeline cho dự án NestJS."],
            ["huy", "Em dựng mẫu cho Flutter và Next.js."],
            ["bao", "Em viết tài liệu hướng dẫn và áp dụng thử cho SaoPay trước."],
        ],
        summary:
            "Thống nhất pipeline CI/CD chuẩn cho mọi dự án: kiểm tra mã, chạy test, build Docker, tự triển khai staging khi merge; " +
            "production bắt buộc duyệt thủ công. Mục tiêu dự án mới có pipeline trong 1 ngày; áp dụng thử cho SaoPay trước.",
        issues: [],
        tasks: [
            { seq: 6, title: "Mẫu pipeline cho dự án NestJS", who: "dinh", due: -30, pri: "medium", status: "done", conf: 0.9 },
            { seq: 7, title: "Mẫu pipeline cho dự án Flutter và Next.js", who: "huy", due: -28, pri: "medium", status: "done", conf: 0.89 },
            { seq: 8, title: "Tài liệu hướng dẫn CI/CD chuẩn", who: "bao", due: -26, pri: "medium", status: "done", conf: 0.88 },
        ],
        decisions: [
            { seq: 3, title: "Pipeline chuẩn: lint, test, build Docker, tự triển khai staging khi merge" },
            { seq: 5, title: "Triển khai production bắt buộc duyệt thủ công" },
        ],
    },
    {
        key: "d2", project: "devops", phase: "completed", title: "Retro sự cố máy chủ staging đầy ổ đĩa",
        description: "Phân tích sự cố staging ngừng triển khai gần 2 giờ.",
        source: "in_person", start: [-12, 16, 0], minutes: 30, host: "bao", sec: "huy", people: ["giang", "dinh"],
        lines: [
            ["bao", "Thứ Ba vừa rồi máy chủ staging đầy ổ đĩa, ba dự án không triển khai được gần hai tiếng."],
            ["huy", "Nguyên nhân là image Docker cũ không được dọn, chiếm hơn tám mươi gigabyte."],
            ["giang", "Log ứng dụng cũng không xoay vòng, có file log hơn mười gigabyte."],
            ["bao", "Chốt dọn image cũ sau mỗi lần triển khai và xoay vòng log hằng ngày, giữ bảy ngày."],
            ["dinh", "Em thêm cảnh báo khi ổ đĩa vượt tám mươi phần trăm."],
            ["bao", "Huy viết script dọn image, Định làm cảnh báo, hạn thứ Sáu."],
        ],
        summary:
            "Staging đầy ổ đĩa khiến 3 dự án không triển khai được gần 2 giờ, do image Docker cũ (>80 GB) và log không xoay vòng. " +
            "Chốt dọn image sau mỗi lần triển khai, xoay vòng log giữ 7 ngày, cảnh báo khi ổ đĩa vượt 80%.",
        issues: [],
        tasks: [
            { seq: 6, title: "Script dọn image Docker cũ sau mỗi lần triển khai", who: "huy", due: -9, pri: "high", status: "done", raw: "thứ Sáu", conf: 0.91 },
            { seq: 6, title: "Cảnh báo khi ổ đĩa máy chủ vượt 80%", who: "dinh", due: -9, pri: "high", status: "done", raw: "thứ Sáu", conf: 0.9 },
            { seq: 4, title: "Xoay vòng log ứng dụng hằng ngày, giữ 7 ngày", who: "bao", due: -5, pri: "medium", status: "in_progress", conf: 0.87 },
        ],
        decisions: [{ seq: 4, title: "Dọn image Docker sau mỗi lần triển khai, xoay vòng log giữ 7 ngày" }],
    },
    {
        key: "d3", project: "devops", phase: "scheduled", title: "Rà soát chi phí cloud tháng 12",
        description: "Xem chi phí hạ tầng theo dự án và cơ hội tiết kiệm.",
        source: "meet", start: [7, 10, 0], minutes: 45, host: "bao", sec: "huy", people: ["admin", "giang"],
        agenda: [["Chi phí theo dự án", 15], ["Máy chủ không dùng đến", 15], ["Kế hoạch quý 1", 15]],
    },

    /* ------------------------------ Tech Day (lưu trữ) */
    {
        key: "e1", project: "techday", phase: "completed", title: "Chốt nội dung landing page Tech Day",
        description: "Thống nhất nội dung và cách làm landing page sự kiện.",
        source: "meet", start: [-72, 10, 0], minutes: 45, host: "phuong", sec: "my", people: ["han"],
        lines: [
            ["phuong", "Landing page Tech Day cần xong trước ngày mở đăng ký."],
            ["my", "Nội dung gồm giới thiệu sự kiện, danh sách diễn giả, lịch trình và form đăng ký."],
            ["han", "Em làm trang tĩnh, form đăng ký gửi về bảng tính cho nhanh."],
            ["phuong", "Đồng ý. Hân dựng trang trong một tuần, My chuẩn bị nội dung diễn giả."],
        ],
        summary: "Landing page Tech Day gồm giới thiệu, diễn giả, lịch trình, form đăng ký; làm trang tĩnh, form gửi về bảng tính.",
        issues: [],
        tasks: [
            { seq: 4, title: "Dựng landing page Tech Day", who: "han", due: -65, pri: "high", status: "done", raw: "trong một tuần", conf: 0.9 },
            { seq: 4, title: "Chuẩn bị nội dung giới thiệu diễn giả", who: "my", due: -66, pri: "medium", status: "done", conf: 0.88 },
        ],
        decisions: [{ seq: 3, title: "Landing page làm trang tĩnh, form đăng ký gửi về bảng tính" }],
    },
    {
        key: "e2", project: "techday", phase: "completed", title: "Tổng kết sự kiện Tech Day 2026",
        description: "Tổng kết kết quả đăng ký và bài học cho sự kiện sau.",
        source: "in_person", start: [-51, 15, 0], minutes: 45, host: "phuong", sec: "my", people: ["han", "admin"],
        lines: [
            ["phuong", "Landing page có hơn tám trăm lượt đăng ký, tỉ lệ chuyển đổi khoảng mười hai phần trăm."],
            ["admin", "Kết quả tốt. Sự kiện sau nên mở đăng ký sớm hơn hai tuần."],
            ["han", "Trang tải nhanh, điểm Lighthouse trên chín mươi lăm."],
            ["my", "Em tổng hợp bài học kinh nghiệm thành tài liệu cho lần sau."],
            ["phuong", "Chốt lưu trữ dự án sau khi có tài liệu tổng kết."],
        ],
        summary: "Tech Day 2026: hơn 800 lượt đăng ký, chuyển đổi ~12%, Lighthouse >95. Sự kiện sau mở đăng ký sớm hơn 2 tuần; lưu trữ dự án sau khi có tài liệu tổng kết.",
        issues: [],
        tasks: [{ seq: 4, title: "Tổng hợp tài liệu bài học kinh nghiệm Tech Day", who: "my", due: -45, pri: "low", status: "done", conf: 0.86 }],
        decisions: [{ seq: 2, title: "Sự kiện sau mở đăng ký sớm hơn 2 tuần" }],
    },
];

/** Task tạo tay (không gắn cuộc họp). */
const MANUAL_TASKS = [
    { key: "m_ssl", project: "saopay", title: "Gia hạn chứng chỉ SSL cho api-staging của SaoPay", who: "huy", due: -6, pri: "urgent", status: "todo", by: "dinh" },
    { project: "saopay", title: "Chuẩn bị tài liệu bàn giao cho đội vận hành SaoPay", who: "my", due: 12, pri: "medium", status: "todo", by: "dinh" },
    { project: "saopay", title: "Chuẩn bị ảnh chụp màn hình và mô tả cho App Store, Google Play", who: "phuong", due: 9, pri: "medium", status: "in_progress", by: "dinh" },
    { project: "tuyensinh", title: "Nhập danh sách ngành và chỉ tiêu tuyển sinh 2027", who: "my", due: 4, pri: "high", status: "blocked", by: "my",
        desc: "Chờ Phòng Đào tạo gửi danh sách ngành và chỉ tiêu chính thức." },
    { project: "tuyensinh", title: "Viết kịch bản trực hỗ trợ thí sinh ngày cao điểm", who: "linh", due: 14, pri: "medium", status: "todo", by: "my" },
    { key: "m_accounts", project: "kho", title: "Cấp tài khoản cho thủ kho Bình Dương", who: "bao", due: 3, pri: "medium", status: "todo", by: "giang" },
    { project: "kho", title: "Rà soát danh mục mã vạch hàng tươi cân ký", who: "ducanh", due: -4, pri: "medium", status: "done", by: "giang" },
    { project: "phongkham", title: "Viết nội dung trang giới thiệu các chuyên khoa", who: "han", due: 8, pri: "low", status: "todo", by: "ducanh" },
    { project: "devops", title: "Nâng cấp PostgreSQL staging lên bản 16", who: "bao", due: 10, pri: "low", status: "todo", by: "bao" },
    { project: "devops", title: "Dashboard giám sát CPU, RAM, ổ đĩa cho toàn bộ máy chủ", who: "giang", due: 7, pri: "medium", status: "in_progress", by: "bao" },
];

/** [task, phụ thuộc vào task, ghi chú] */
const DEPENDENCIES = [
    ["rc_regression", "rc_paging", "Cần màn lịch sử giao dịch bản mới để chạy hồi quy."],
    ["rc_build", "rc_appstore", "Bản RC cần hồ sơ App Store đã duyệt."],
    ["kho_env", "m_accounts", "Môi trường chạy thử cần tài khoản thủ kho."],
];

/** Cảnh báo đã được người phụ trách ghi nhận kèm lý do. */
const ACKNOWLEDGED = { m_ssl: { reason: "Đã liên hệ bên cấp chứng chỉ, chờ xác minh tên miền.", by: "dinh" } };

/** Ghi chú trong cuộc họp (tab Ghi chú hiện ở cuộc họp trực tiếp và tải lên). */
const NOTES = [
    { meeting: "s1", author: "dinh", type: "info", shared: true, at: 5, body: "Khách hàng ưu tiên ra mắt đúng hạn hơn số lượng tính năng." },
    { meeting: "s1", author: "admin", type: "idea", shared: true, at: 50, body: "Có thể tái sử dụng module thanh toán cho các dự án sau." },
    { meeting: "s1", author: "giang", type: "action", shared: false, at: 60, body: "Hỏi chị Lan tài liệu API của đối tác eKYC trước Sprint 3." },
    { meeting: "s4", author: "dinh", type: "info", shared: true, at: 3, body: "Ba giao dịch bị trùng đã được khoá tạm, chưa phát sinh khiếu nại." },
    { meeting: "s4", author: "admin", type: "idea", shared: true, at: 20, body: "Nên có dashboard đối soát giao dịch theo giờ cho bộ phận vận hành." },
    { meeting: "s4", author: "tam", type: "question", shared: false, at: 30, body: "Có cần giả lập mạng 2G khi test không?" },
    { meeting: "s4", author: "my", type: "decision", shared: true, at: 38, body: "Hoàn tiền cho 3 khách hàng trong 24 giờ, kèm thư xin lỗi." },
    { meeting: "s7", author: "dinh", type: "action", shared: false, at: 4, body: "Gọi chị Lan sau 10h về tài khoản Apple Developer." },
    { meeting: "s9", author: "dinh", type: "info", shared: false, body: "Chuẩn bị số liệu velocity 6 sprint và danh sách lỗi còn mở trước buổi planning." },
    { meeting: "t1", author: "my", type: "info", shared: true, at: 4, body: "Thầy Hùng (Phòng Đào tạo) là đầu mối duyệt nội dung cổng tuyển sinh." },
    { meeting: "t1", author: "dinh", type: "idea", shared: true, at: 25, body: "Có thể dùng lại module thanh toán QR của SaoPay cho lệ phí xét tuyển." },
    { meeting: "t1", author: "linh", type: "question", shared: false, at: 70, body: "Kiểm thử tải chạy trên staging hay dựng môi trường riêng?" },
    { meeting: "t3", author: "linh", type: "info", shared: true, at: 6, body: "Báo cáo kiểm thử tải lần 1: p95 = 2,8 giây ở 2.000 người dùng." },
    { meeting: "t3", author: "huy", type: "action", shared: false, at: 15, body: "Thử Redis cluster trên staging trước khi lên production." },
    { meeting: "t4", author: "my", type: "clarify", shared: true, at: 30, body: "Trường sẽ trả lời về hoàn lệ phí trước 15/12." },
    { meeting: "t5", author: "my", type: "info", shared: false, body: "Mang 2 bản in biên bản nghiệm thu và báo cáo kiểm thử tải." },
    { meeting: "k1", author: "ducanh", type: "info", shared: true, at: 10, body: "Kho tổng có 4 khu: khô, mát, lạnh, đông." },
    { meeting: "k1", author: "giang", type: "idea", shared: true, at: 45, body: "App tô màu hàng sắp hết hạn trong 3 ngày để thủ kho ưu tiên xuất." },
    { meeting: "k1", author: "my", type: "question", shared: true, at: 80, body: "Thủ kho có cần xem báo cáo tồn kho trên điện thoại không?" },
    { meeting: "k4", author: "giang", type: "action", shared: false, body: "Chuẩn bị 5 máy quét đã cài app và dữ liệu mẫu cho buổi đào tạo." },
    { meeting: "p1", author: "phuong", type: "idea", shared: true, at: 15, body: "Thêm ảnh và giới thiệu ngắn của bác sĩ để bệnh nhân dễ chọn." },
    { meeting: "p1", author: "ducanh", type: "info", shared: true, at: 30, body: "Phòng khám có 6 chuyên khoa, 14 bác sĩ, làm việc cả Chủ nhật." },
    { meeting: "p3", author: "ducanh", type: "decision", shared: true, at: 20, body: "Chọn nhà cung cấp SMS có API trạng thái gửi." },
    { meeting: "d1", author: "admin", type: "info", shared: true, at: 10, body: "Ưu tiên áp dụng pipeline chuẩn cho SaoPay và Cổng tuyển sinh trước." },
    { meeting: "d2", author: "bao", type: "action", shared: true, at: 20, body: "Bổ sung mục dung lượng ổ đĩa vào checklist trực hằng tuần." },
    { meeting: "e2", author: "phuong", type: "info", shared: true, at: 5, body: "Nguồn đăng ký chính: Facebook 54%, email 31%, giới thiệu 15%." },
];

/* ------------------------------------------------------------- helpers */

const q = (name) => `"${name.replace(/"/g, '""')}"`;
const T = (table) => `${q(SCHEMA)}.${q(table)}`;
const isPlainJson = (v) => v !== null && typeof v === "object" && !(v instanceof Date);
const written = {};

async function insert(db, table, row) {
    const data = { createdAt: NOW, updatedAt: NOW, ...row };
    const cols = Object.keys(data).filter((k) => data[k] !== undefined);
    const values = cols.map((k) => (isPlainJson(data[k]) ? JSON.stringify(data[k]) : data[k]));
    await db.query(
        `INSERT INTO ${T(table)} (${cols.map(q).join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
        values,
    );
    written[table] = (written[table] ?? 0) + 1;
    return data;
}

const REQUIRED_TABLES = [
    "User", "workspaces", "workspace_members", "workspace_settings", "projects", "project_members", "meetings",
    "meeting_participants", "agenda_items", "transcript_versions", "transcript_segments", "speaker_aliases",
    "meeting_minutes", "minutes_versions", "review_batches", "review_items", "action_items", "action_item_citations",
    "decisions", "decision_citations", "task_dependencies", "notes", "risk_flags", "processing_jobs", "activity_logs",
    "outbox_events",
];

const PRIORITY_LABEL = { low: "thấp", medium: "trung bình", high: "cao", urgent: "khẩn" };
const TASK_STATUS_LABEL = { todo: "chưa làm", in_progress: "đang làm", blocked: "bị chặn", done: "đã xong" };

/* ---------------------------------------------------------------- main */

async function main() {
    const db = new Client({
        host: process.env.SQL_HOST || "localhost",
        port: Number(process.env.SQL_PORT || 5432),
        user: process.env.SQL_USER,
        password: process.env.SQL_PASSWORD,
        database: process.env.SQL_DB,
    });
    await db.connect();
    try {
        const { rows: present } = await db.query(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = $1",
            [SCHEMA],
        );
        const have = new Set(present.map((r) => r.table_name));
        const missing = REQUIRED_TABLES.filter((t) => !have.has(t));
        if (missing.length) throw new Error(`Schema "${SCHEMA}" thiếu bảng: ${missing.join(", ")}.`);

        // Tài khoản thật phải có sẵn; thiếu thì dừng trước khi ghi gì.
        const uid = {};
        const nameOf = {};
        const emailOf = {};
        for (const [key, r] of Object.entries(REAL)) {
            const { rows } = await db.query(
                `SELECT "_id", "fullname", "username", "email" FROM ${T("User")} WHERE "username" = $1`,
                [r.username],
            );
            if (!rows.length) throw new Error(`Không thấy tài khoản ${r.username} — dừng, không ghi gì.`);
            uid[key] = rows[0]._id;
            nameOf[key] = rows[0].fullname || rows[0].username;
            emailOf[key] = rows[0].email || (r.username.includes("@") ? r.username : undefined);
        }
        const { rows: slugOwner } = await db.query(
            `SELECT "_id" FROM ${T("workspaces")} WHERE "slug" = $1 AND "_id" <> $2`,
            [SLUG, WORKSPACE_ID],
        );
        if (slugOwner.length) throw new Error(`Slug "${SLUG}" đã thuộc workspace khác — dừng để không đụng dữ liệu thật.`);

        // Mật khẩu ngẫu nhiên cho người hư cấu: không ai đăng nhập bằng họ.
        const randomHash = await hash(crypto.randomBytes(24).toString("base64"), 10);
        await db.query("BEGIN");

        // 1. Xoá dữ liệu cũ của workspace này ở mọi bảng có workspaceId.
        const { rows: scoped } = await db.query(
            `SELECT table_name FROM information_schema.columns WHERE table_schema = $1 AND column_name = 'workspaceId'`,
            [SCHEMA],
        );
        let removed = 0;
        for (const { table_name } of scoped) {
            removed += (await db.query(`DELETE FROM ${T(table_name)} WHERE "workspaceId" = $1`, [WORKSPACE_ID])).rowCount;
        }

        // 2. Người hư cấu: tạo mới; có rồi thì chỉ cập nhật tên (không đổi mật khẩu).
        let n = 0;
        for (const [key, u] of Object.entries(FAKE)) {
            n += 1;
            const { rows } = await db.query(
                `INSERT INTO ${T("User")} ("_id", "username", "password", "email", "firstname", "lastname", "fullname",
                    "timezone", "language", "systemRole", "createdAt", "updatedAt")
                 VALUES ($1, $2, $3, $2, $4, $5, $6, 'Asia/Ho_Chi_Minh', 'vi', 'USER', $7, $7)
                 ON CONFLICT ("username") DO UPDATE SET "firstname" = EXCLUDED."firstname", "lastname" = EXCLUDED."lastname",
                    "fullname" = EXCLUDED."fullname", "updatedAt" = EXCLUDED."updatedAt"
                 RETURNING "_id"`,
                [id("user", n), u.email, randomHash, u.first, u.last, u.fullname, NOW],
            );
            uid[key] = rows[0]._id;
            nameOf[key] = u.fullname;
            emailOf[key] = u.email;
        }

        // 3. Workspace, cài đặt, thành viên.
        await db.query(
            `INSERT INTO ${T("workspaces")} ("_id", "name", "slug", "ownerId", "plan", "timezone", "createdAt", "updatedAt")
             VALUES ($1, $2, $3, $4, 'pro', 'Asia/Ho_Chi_Minh', $5, $6)
             ON CONFLICT ("_id") DO UPDATE SET "name" = EXCLUDED."name", "slug" = EXCLUDED."slug", "ownerId" = EXCLUDED."ownerId",
                "plan" = EXCLUDED."plan", "timezone" = EXCLUDED."timezone", "deletedAt" = NULL, "updatedAt" = EXCLUDED."updatedAt"`,
            [WORKSPACE_ID, WORKSPACE_NAME, SLUG, uid.admin, at(-90), NOW],
        );
        written.workspaces = 1;
        const W = WORKSPACE_ID;
        await insert(db, "workspace_settings", {
            _id: id("setting"), workspaceId: W, audioRetentionDays: 90, transcriptRetentionDays: 365,
            autoJoinEnabled: false, autoSyncEnabled: false,
        });
        for (const key of [...Object.keys(REAL), ...Object.keys(FAKE)]) {
            const role = REAL[key]?.wsRole ?? FAKE[key]?.wsRole ?? "MEMBER";
            await insert(db, "workspace_members", {
                _id: id("workspaceMember"), workspaceId: W, userId: uid[key], role, status: "active",
                joinedAt: at(-90), createdAt: at(-90),
            });
        }

        // 4. Dự án và thành viên.
        const pid = {};
        const pmOf = {};
        for (const [key, p] of Object.entries(PROJECTS)) {
            pid[key] = id("project");
            pmOf[key] = p.members.find(([, role]) => role === "PM")[0];
            await insert(db, "projects", {
                _id: pid[key], workspaceId: W, name: p.name, description: p.description, status: p.status ?? "active",
                createdById: uid[pmOf[key]], createdAt: at(p.createdAt),
            });
            for (const [user, role, discipline] of p.members) {
                await insert(db, "project_members", {
                    _id: id("projectMember"), workspaceId: W, projectId: pid[key], userId: uid[user], role, discipline,
                    createdAt: at(p.createdAt),
                });
            }
        }

        // 5. Cuộc họp.
        const taskId = {};
        const taskInfo = []; // để tính cảnh báo
        const mid = {};
        const meetingRow = {};
        const mustCite = [];
        const toIndex = []; // [sourceType, sourceId, meetingKey, items, sourceVersion]
        for (const m of MEETINGS) {
            const meetingId = (mid[m.key] = id("meeting"));
            const start = at(...m.start);
            const end = addMin(start, m.minutes);
            const ended = m.phase !== "scheduled";
            const approver = uid[pmOf[m.project]];
            const online = m.source === "meet";
            meetingRow[m.key] = await insert(db, "meetings", {
                _id: meetingId, workspaceId: W, projectId: pid[m.project], title: m.title, description: m.description,
                sourceType: online ? "meeting_link" : m.source, platform: online ? "google_meet" : undefined,
                meetingUrl: online ? `https://meet.google.com/${meetCode(m.key)}` : undefined,
                language: "vi", accessScope: "project", status: ended ? "ended" : "scheduled",
                scheduledStartAt: start, scheduledEndAt: end,
                actualStartAt: ended ? start : undefined, actualEndAt: ended ? end : undefined,
                processingStatus: ended ? "done" : undefined,
                createdById: uid[m.host], createdAt: addMin(start, -3 * 24 * 60),
            });
            const roleOf = new Map([[m.host, "host"]]);
            if (m.sec !== m.host) roleOf.set(m.sec, "secretary");
            else roleOf.set(m.host, "secretary");
            for (const p of m.people) if (!roleOf.has(p)) roleOf.set(p, "participant");
            for (const [user, role] of roleOf) {
                await insert(db, "meeting_participants", {
                    _id: id("participant"), workspaceId: W, meetingId, userId: uid[user],
                    displayName: nameOf[user], email: emailOf[user], role,
                });
            }
            for (const [i, [title, plannedMinutes]] of (m.agenda ?? []).entries()) {
                await insert(db, "agenda_items", { _id: id("agenda"), workspaceId: W, meetingId, title, sequence: i + 1, plannedMinutes });
            }
            if (!m.lines) continue;

            // Transcript + nhãn người nói đã xác nhận.
            const recordedAt = addMin(end, 8);
            const transcriptId = id("transcript");
            await insert(db, "transcript_versions", {
                _id: transcriptId, workspaceId: W, meetingId, versionNo: 1, source: "stt", aiRunId: `showcase-stt-${m.key}`,
                createdById: uid[m.sec], recordedById: uid[m.sec], isCurrent: true, createdAt: recordedAt,
            });
            const speakers = [...new Set(m.lines.map(([s]) => s))];
            const labelOf = (s) => `Người nói ${speakers.indexOf(s) + 1}`;
            for (const s of speakers) {
                await insert(db, "speaker_aliases", {
                    _id: id("alias"), workspaceId: W, meetingId, transcriptVersionId: transcriptId, speakerLabel: labelOf(s),
                    displayName: nameOf[s], userId: uid[s], confirmedById: uid[m.sec], confirmedAt: recordedAt, createdAt: recordedAt,
                });
            }
            const segments = [];
            let cursor = 4_000;
            for (const [i, [speaker, text]] of m.lines.entries()) {
                const duration = 3_000 + text.length * 65;
                const seg = {
                    _id: id("segment"), workspaceId: W, meetingId, transcriptVersionId: transcriptId,
                    speakerLabel: labelOf(speaker), speakerUserId: uid[speaker], identityStatus: "confirmed",
                    identityScore: 0.86 + ((i * 7) % 10) / 100, startMs: cursor, endMs: cursor + duration, text, rawText: text,
                    confidence: 0.9 + ((i * 3) % 8) / 100, language: "vi", isOverlapping: false, sequence: i + 1, createdAt: recordedAt,
                };
                await insert(db, "transcript_segments", seg);
                segments.push(seg);
                cursor += duration + 1_200 + ((i * 377) % 2_500);
            }
            toIndex.push(["transcript", transcriptId, m.key,
                segments.map((s, i) => ({ text: s.text, speaker: nameOf[m.lines[i][0]], startMs: s.startMs, endMs: s.endMs })), "1"]);
            const segAt = (seq) => segments[Math.min(Math.max(seq ?? 1, 1), segments.length) - 1];

            // Biên bản.
            const completed = m.phase === "completed";
            const minutesStatus = completed ? "approved" : m.phase === "pending_review" ? "pending_approval" : "draft";
            const minutesId = id("minutes");
            const versionId = id("minutesVersion");
            const approvedAt = addMin(end, 20 * 60);
            await insert(db, "minutes_versions", {
                _id: versionId, workspaceId: W, meetingMinutesId: minutesId, versionNo: 1, summary: m.summary,
                openIssues: m.issues.map((title) => ({ title })), status: minutesStatus,
                sourceTranscriptVersionId: transcriptId, aiRunId: `showcase-ai-${m.key}`, recordedById: uid[m.sec],
                approvedById: completed ? approver : undefined, approvedAt: completed ? approvedAt : undefined,
                createdAt: addMin(recordedAt, 3),
            });
            await insert(db, "meeting_minutes", {
                _id: minutesId, workspaceId: W, meetingId, currentVersionId: versionId,
                approvedVersionId: completed ? versionId : undefined, createdAt: addMin(recordedAt, 3),
            });
            await insert(db, "processing_jobs", {
                _id: id("job"), workspaceId: W, meetingId, type: "transcribe", status: "succeeded",
                idempotencyKey: `showcase:${meetingId}:transcribe`, payload: { recordedById: uid[m.sec], language: "vi" },
                result: { transcriptVersionId: transcriptId, segments: segments.length }, retryCount: 0,
                startedAt: addMin(end, 1), finishedAt: recordedAt, createdAt: addMin(end, 1),
            });
            await insert(db, "processing_jobs", {
                _id: id("job"), workspaceId: W, meetingId, type: "summarize", status: "succeeded",
                idempotencyKey: `showcase:${meetingId}:summarize`, payload: { recordedById: uid[m.sec] },
                result: { minutesVersionId: versionId }, retryCount: 0,
                startedAt: addMin(recordedAt, 1), finishedAt: addMin(recordedAt, 3), createdAt: addMin(recordedAt, 1),
            });
            if (completed) toIndex.push(["minutes", versionId, m.key,
                [{ title: "Tóm tắt", text: m.summary }, ...m.issues.map((t) => ({ title: "Vấn đề còn mở", text: t }))], "1"]);

            // Đề xuất AI → hàng đợi duyệt; cuộc họp đã duyệt thì thành task/quyết định chính thức.
            const batchId = id("batch");
            await insert(db, "review_batches", {
                _id: batchId, workspaceId: W, meetingId, status: completed ? "completed" : "pending",
                sourceTranscriptVersionId: transcriptId, aiRunId: `showcase-ai-${m.key}`,
                reviewerId: completed ? approver : undefined, reviewedAt: completed ? approvedAt : undefined,
                createdAt: addMin(recordedAt, 3),
            });
            const proposals = [
                ...m.tasks.map((t) => ({ type: "action_item", ...t })),
                ...m.decisions.map((d) => ({ type: "decision", ...d })),
                ...(m.rejected ?? []).map((r) => ({ type: "action_item", ...r, rejectedReason: r.reason })),
                ...m.issues.map((title) => ({ type: "open_issue", title })),
            ];
            for (const p of proposals) {
                const seg = p.seq ? segAt(p.seq) : undefined;
                const hint = p.who ? (nameOf[p.who].split(" ").pop()) : undefined;
                const original =
                    p.type === "action_item"
                        ? { title: p.title, description: p.desc, assigneeHint: hint, deadlineRawText: p.raw,
                            priority: p.pri ?? "medium", confidence: p.conf ?? 0.6, quote: seg?.text, transcriptSequence: p.seq }
                        : p.type === "decision"
                          ? { title: p.title, quote: seg?.text, transcriptSequence: p.seq }
                          : { title: p.title };
                const payload = { ...original };
                if (p.who) payload.assigneeId = uid[p.who];
                if (p.due !== undefined) payload.deadline = day(p.due);
                const itemId = id("reviewItem");
                const row = {
                    _id: itemId, workspaceId: W, reviewBatchId: batchId, type: p.type,
                    originalPayload: JSON.parse(JSON.stringify(original)), payload: JSON.parse(JSON.stringify(payload)),
                    status: !completed ? "pending" : p.rejectedReason ? "rejected" : "approved",
                    createdAt: addMin(recordedAt, 3),
                };
                if (completed) Object.assign(row, { editedById: approver, editedAt: approvedAt });
                if (p.rejectedReason) row.rejectReason = p.rejectedReason;

                if (completed && p.type === "action_item" && !p.rejectedReason) {
                    const tId = id("task");
                    if (p.key) taskId[p.key] = tId;
                    row.actionItemId = tId;
                    const task = {
                        _id: tId, workspaceId: W, projectId: pid[m.project], meetingId, reviewItemId: itemId,
                        title: p.title, description: p.desc, proposerId: uid[m.host], assigneeId: uid[p.who], approverId: approver,
                        deadline: deadlineAt(p.due), deadlineRawText: p.raw, deadlineNeedsConfirm: false, priority: p.pri, status: p.status,
                        source: "ai", confidence: p.conf, createdById: approver, createdAt: approvedAt,
                        updatedAt: p.status === "todo" ? approvedAt : p.status === "done" ? deadlineAt(Math.min(p.due, 0) - 1) : addMin(NOW, -180),
                    };
                    await insert(db, "action_items", task);
                    taskInfo.push({ ...p, id: tId, project: m.project, meeting: m.key });
                    mustCite.push(["task", tId, meetingId, seg]);
                    toIndex.push(["action_item", tId, m.key, [{ title: p.title, text: [
                        p.title, p.desc, `Người thực hiện: ${nameOf[p.who]}`, `Hạn: ${viDate.format(deadlineAt(p.due))}`,
                        `Ưu tiên: ${PRIORITY_LABEL[p.pri]}`, `Trạng thái: ${TASK_STATUS_LABEL[p.status]}`,
                        seg ? `Trích lời: "${seg.text}"` : "",
                    ].filter(Boolean).join("\n") }]]);
                }
                if (completed && p.type === "decision") {
                    const dId = id("decision");
                    row.decisionId = dId;
                    await insert(db, "decisions", {
                        _id: dId, workspaceId: W, meetingId, title: p.title, decidedById: approver,
                        status: "agreed", source: "ai", reviewItemId: itemId, createdAt: approvedAt,
                    });
                    mustCite.push(["decision", dId, meetingId, seg]);
                    toIndex.push(["decision", dId, m.key, [{ title: p.title, text: [
                        p.title, "Trạng thái: đã thống nhất", seg ? `Trích lời: "${seg.text}"` : "",
                    ].filter(Boolean).join("\n") }]]);
                }
                await insert(db, "review_items", row);
            }

            if (completed) {
                await insert(db, "activity_logs", {
                    _id: id("activity"), workspaceId: W, actorId: approver, type: "minutes_approved",
                    target: `${m.title} · v1`, meetingId, projectId: pid[m.project], createdAt: approvedAt,
                });
                for (const t of m.tasks) {
                    await insert(db, "activity_logs", {
                        _id: id("activity"), workspaceId: W, actorId: approver, type: "task_approved",
                        target: `${t.title} · ${m.title}`, meetingId, projectId: pid[m.project], createdAt: addMin(approvedAt, 2),
                    });
                }
                for (const s of speakers) {
                    await insert(db, "activity_logs", {
                        _id: id("activity"), workspaceId: W, actorId: uid[m.sec], type: "speaker_assigned",
                        target: `${labelOf(s)} → ${nameOf[s]} · ${m.title}`, meetingId, projectId: pid[m.project], createdAt: addMin(recordedAt, 30),
                    });
                }
            }
        }

        // Trích dẫn transcript cho task/quyết định đã duyệt.
        for (const [kind, ownerId, meetingId, seg] of mustCite) {
            if (!seg) continue;
            const base = {
                workspaceId: W, transcriptSegmentId: seg._id, transcriptVersionId: seg.transcriptVersionId,
                startMs: seg.startMs, endMs: seg.endMs, quote: seg.text,
            };
            if (kind === "task") {
                await insert(db, "action_item_citations", { _id: id("taskCitation"), actionItemId: ownerId, meetingId, sourceType: "transcript", ...base });
            } else {
                await insert(db, "decision_citations", { _id: id("decisionCitation"), decisionId: ownerId, ...base });
            }
        }

        // 6. Task tạo tay.
        for (const t of MANUAL_TASKS) {
            const tId = id("task");
            if (t.key) taskId[t.key] = tId;
            await insert(db, "action_items", {
                _id: tId, workspaceId: W, projectId: pid[t.project], title: t.title, description: t.desc,
                proposerId: uid[t.by], assigneeId: uid[t.who], approverId: uid[t.by], deadline: deadlineAt(t.due),
                deadlineNeedsConfirm: false, priority: t.pri, status: t.status, source: "manual",
                createdById: uid[t.by], createdAt: at(-15), updatedAt: t.status === "todo" ? at(-15) : at(-2),
            });
            taskInfo.push({ ...t, id: tId });
        }
        for (const [task, dependsOn, note] of DEPENDENCIES) {
            if (!taskId[task] || !taskId[dependsOn]) throw new Error(`Phụ thuộc thiếu task: ${task} → ${dependsOn}`);
            await insert(db, "task_dependencies", {
                _id: id("dependency"), workspaceId: W, actionItemId: taskId[task], dependsOnActionItemId: taskId[dependsOn], note,
            });
        }

        // 7. Ghi chú.
        for (const nt of NOTES) {
            const m = MEETINGS.find((x) => x.key === nt.meeting);
            const start = at(...m.start);
            await insert(db, "notes", {
                _id: id("note"), workspaceId: W, meetingId: mid[nt.meeting], authorId: uid[nt.author], type: nt.type,
                visibility: nt.shared ? "shared" : "private", sharedAt: nt.shared ? addMin(start, (nt.at ?? 0) + 1) : undefined,
                body: nt.body, recordingMs: nt.at ? nt.at * 60_000 : undefined,
                createdAt: nt.at ? addMin(start, nt.at) : addMin(start, -20 * 60),
            });
        }

        // 8. Cảnh báo rủi ro (cùng luật, dedupKey với risk-rules.ts để bộ quét cập nhật đúng dòng).
        const lateDays = (due) => Math.round((Date.parse(`${TODAY}T00:00:00Z`) - Date.parse(`${day(due)}T00:00:00Z`)) / 864e5);
        for (const t of taskInfo) {
            if (t.status === "done") continue;
            const late = lateDays(t.due);
            if (late <= 0) continue;
            const ack = ACKNOWLEDGED[t.key];
            await insert(db, "risk_flags", {
                _id: id("risk"), workspaceId: W, projectId: pid[t.project], meetingId: t.meeting ? mid[t.meeting] : undefined,
                userId: uid[t.who], actionItemId: t.id, type: "overdue",
                severity: late > 7 ? "critical" : late > 3 ? "high" : "medium",
                title: `Task quá hạn ${late} ngày`,
                description: `"${t.title}" hạn ${day(t.due).split("-").reverse().join("/")}, chưa xong.`,
                ruleKey: "task.overdue",
                evidence: { deadline: day(t.due), daysLate: late, status: t.status, ...(ack ? { ackReason: ack.reason, ackBy: uid[ack.by] } : {}) },
                dedupKey: `overdue|${t.id}`, status: ack ? "acknowledged" : "open", detectedAt: at(-late + 1, 0, 15),
            });
        }
        for (const [task, dependsOn] of DEPENDENCIES) {
            const t = taskInfo.find((x) => x.id === taskId[task]);
            const dep = taskInfo.find((x) => x.id === taskId[dependsOn]);
            if (dep.status === "done") continue;
            await insert(db, "risk_flags", {
                _id: id("risk"), workspaceId: W, projectId: pid[t.project], meetingId: t.meeting ? mid[t.meeting] : undefined,
                userId: uid[t.who], actionItemId: t.id, type: "blocked_dependency", severity: "medium",
                title: "Phụ thuộc chưa xong", description: `Chờ: ${dep.title}`, ruleKey: "task.dependency_open",
                evidence: { dependsOn: dep.id, dependsOnTitle: dep.title, dependsOnStatus: dep.status },
                dedupKey: `dependency|${t.id}|${dep.id}`, status: "open", detectedAt: at(-2, 0, 15),
            });
        }

        // 9. Lập chỉ mục tri thức: phát lệnh qua outbox như KnowledgeIndexService.
        for (const [sourceType, sourceId, key, items, sourceVersion] of toIndex) {
            const m = MEETINGS.find((x) => x.key === key);
            const meeting = meetingRow[key];
            const envelope = {
                eventId: crypto.randomUUID(), eventType: "knowledge.index.requested", eventVersion: 1,
                occurredAt: new Date().toISOString(), workspaceId: W, correlationId: meeting._id,
                payload: {
                    meetingId: meeting._id, projectId: pid[m.project], meetingTitle: m.title,
                    meetingDate: new Date(meeting.actualStartAt ?? meeting.scheduledStartAt).toISOString(),
                    sourceType, sourceId, ...(sourceVersion ? { sourceVersion } : {}), items,
                },
            };
            await insert(db, "outbox_events", {
                _id: crypto.randomBytes(12).toString("hex"), aggregateType: sourceType, aggregateId: sourceId,
                eventType: "knowledge.index.requested", eventVersion: 1, payload: envelope, status: "pending", retryCount: 0,
            });
        }

        if (DRY_RUN) {
            await db.query("ROLLBACK");
            console.log("[seed-showcase] Chạy thử (SEED_SHOWCASE_DRY_RUN=1): mọi lệnh ghi hợp lệ, đã ROLLBACK, không lưu gì.");
            console.table(written);
            return;
        }
        await db.query("COMMIT");
        console.log(`[seed-showcase] Xong. Workspace "${WORKSPACE_NAME}" (${W}), đã xoá ${removed} dòng cũ.`);
        console.table(written);
        console.log("[seed-showcase] Thành viên thật:", Object.keys(REAL).map((k) => nameOf[k]).join(", "));
    } catch (err) {
        await db.query("ROLLBACK").catch(() => undefined);
        throw err;
    } finally {
        await db.end();
    }
}

main().catch((err) => {
    console.error(`[seed-showcase] Lỗi, không ghi gì: ${err.message}`);
    process.exit(1);
});
