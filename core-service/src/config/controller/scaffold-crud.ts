import { BaseControllerConfig, BaseRoute } from "./base-controller.interface";

type Routes = NonNullable<BaseControllerConfig["routes"]>;

/**
 * Controller CRUD sinh sẵn của khung dự án (BaseControllerFactory).
 *
 * Giao diện web, app, extension, bot và integration-service chỉ gọi API nghiệp
 * vụ (/workflow, /me, /meeting-processing...) cùng hai route tạo mới
 * POST /workspace, POST /project. Các route CRUD còn lại, cùng các controller mẫu
 * của khung (audit-log, event, file, setting, websocket...), không ai dùng nên
 * mặc định KHÔNG đăng ký, để bề mặt API chỉ còn những gì cần. Đặt
 * CORE_SCAFFOLD_CRUD=true để bật lại (công cụ quản trị, kịch bản thực nghiệm cũ).
 */
export const scaffoldCrudEnabled = () => process.env.CORE_SCAFFOLD_CRUD === "true";

/** Controller chỉ có CRUD sinh sẵn: đăng ký khi bật CORE_SCAFFOLD_CRUD. */
export function scaffoldCrud<T>(controllers: T[]): T[] {
    return scaffoldCrudEnabled() ? controllers : [];
}

const ALL_ROUTES: BaseRoute[] = [
    "create",
    "getMany",
    "getPage",
    "getById",
    "getOne",
    "updateById",
    "updateByIds",
    "upsert",
    "getOneOrUpsert",
    "deleteById",
    "deleteByIds",
    "importDefinition",
    "importXlsxTemplate",
    "importValidate",
    "importInsert",
    "exportDefinition",
    "exportXlsx",
];

/** Giữ lại các route có client gọi (`keep`), tắt phần còn lại trừ khi bật CORE_SCAFFOLD_CRUD. */
export function crudOnly(routes: Routes, keep: BaseRoute[]): Routes {
    if (scaffoldCrudEnabled()) return routes;
    const out: Routes = { ...routes };
    for (const route of ALL_ROUTES) {
        if (!keep.includes(route)) out[route] = { ...(out[route] || {}), enable: false };
    }
    return out;
}
