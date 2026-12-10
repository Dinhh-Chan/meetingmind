import { Configuration } from "@config/configuration";
import { ApiError } from "@config/exception/api-error";
import { MailService } from "@module/mail/mail.service";
import { UserService } from "@module/user/service/user.service";
import {
    WorkspaceMemberRole,
    WorkspaceMemberStatus,
} from "@module/workspace-member/common/constant";
import { WorkspaceMemberService } from "@module/workspace-member/services/workspace-member.service";
import { WorkspaceService } from "@module/workspace/services/workspace.service";
import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";

interface InvitePayload {
    typ: "workspace-invite";
    ws: string;
    email: string;
    role: WorkspaceMemberRole;
    by: string;
}

/** Link mời hết hạn sau số ngày này. */
const INVITE_DAYS = 7;

const roleLabel: Record<string, string> = {
    ADMIN: "quản trị viên",
    MEMBER: "thành viên",
    VIEWER: "người xem",
};

const escapeHtml = (s: string) =>
    s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/**
 * Lời mời vào workspace qua email. Lời mời là token ký: người nhận mở link,
 * đăng ký hoặc đăng nhập bằng đúng email được mời thì vào workspace với vai trò
 * đã chọn. Người đã có tài khoản còn có membership `invited` để chấp nhận /
 * từ chối ngay trong ứng dụng.
 */
@Injectable()
export class InvitationService {
    private readonly logger = new Logger(InvitationService.name);

    constructor(
        private readonly jwtService: JwtService,
        private readonly configService: ConfigService<Configuration>,
        private readonly mailService: MailService,
        private readonly userService: UserService,
        private readonly workspaceService: WorkspaceService,
        private readonly workspaceMemberService: WorkspaceMemberService,
    ) {}

    /** Khoá riêng cho lời mời: token mời không dùng làm access token được. */
    private get secret() {
        return `${this.configService.get("jwt", { infer: true }).secret}:workspace-invite`;
    }

    private async userById(id: string) {
        const [user] = await this.userService.getMany(null, { _id: id }, { enableDataPartition: false });
        return user;
    }

    private async mailContext(inviterId: string, workspaceId: string) {
        const [inviter, workspace] = await Promise.all([
            this.userById(inviterId),
            this.workspaceService.getById(null, workspaceId),
        ]);
        return {
            inviterName: inviter?.fullname || inviter?.username || "Một thành viên",
            workspaceName: workspace?.name ?? "MeetingMind",
            appUrl: this.configService.get("appUrl", { infer: true }),
        };
    }

    /**
     * Gửi mail mời. `hasAccount`: người nhận đã có tài khoản, lời mời đã nằm
     * trong ứng dụng (chuông thông báo) nên mail chỉ là kênh phụ: thiếu cấu hình
     * hay gửi lỗi thì bỏ qua, không chặn việc mời.
     */
    async sendInvite(
        inviterId: string,
        workspaceId: string,
        email: string,
        role: WorkspaceMemberRole,
        hasAccount = false,
    ) {
        if (!this.mailService.enabled) {
            if (hasAccount) return { invited: true, email, mailed: false };
            throw ApiError.BadRequest("error-mail-not-configured");
        }
        const payload: InvitePayload = { typ: "workspace-invite", ws: workspaceId, email, role, by: inviterId };
        const token = await this.jwtService.signAsync(payload, {
            secret: this.secret,
            expiresIn: `${INVITE_DAYS}d`,
        });
        const { inviterName, workspaceName, appUrl } = await this.mailContext(inviterId, workspaceId);
        const link = `${appUrl}/invite?token=${encodeURIComponent(token)}`;
        const subject = `${inviterName} mời bạn tham gia ${workspaceName} trên MeetingMind`;
        const text = [
            `${inviterName} mời bạn tham gia workspace "${workspaceName}" trên MeetingMind với vai trò ${roleLabel[role] ?? role}.`,
            "",
            hasAccount
                ? "Đăng nhập MeetingMind rồi chấp nhận hoặc từ chối lời mời ở chuông thông báo, hoặc mở link sau:"
                : `Mở link sau để tạo tài khoản hoặc đăng nhập bằng Google (dùng đúng email ${email}):`,
            link,
            "",
            `Link có hiệu lực ${INVITE_DAYS} ngày.`,
        ].join("\n");
        const html = `
<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1f2433">
  <h2 style="color:#3B6FE5;margin-bottom:8px">MeetingMind</h2>
  <p><b>${escapeHtml(inviterName)}</b> mời bạn tham gia workspace <b>${escapeHtml(workspaceName)}</b> với vai trò ${escapeHtml(roleLabel[role] ?? role)}.</p>
  <p>${
      hasAccount
          ? "Đăng nhập MeetingMind rồi chấp nhận hoặc từ chối lời mời ở chuông thông báo, hoặc bấm nút dưới đây."
          : `Tạo tài khoản hoặc đăng nhập bằng Google, dùng đúng email <b>${escapeHtml(email)}</b>.`
  }</p>
  <p style="margin:24px 0"><a href="${link}" style="background:#3B6FE5;color:#fff;padding:11px 20px;border-radius:10px;text-decoration:none;font-weight:bold">Nhận lời mời</a></p>
  <p style="font-size:13px;color:#6b7280">Link có hiệu lực ${INVITE_DAYS} ngày. Nếu không phải bạn, hãy bỏ qua email này.</p>
</div>`;
        try {
            await this.mailService.send({ to: email, subject, text, html });
        } catch (err) {
            // Lỗi SMTP (sai mật khẩu ứng dụng, Gmail chặn…) chỉ ghi log; người dùng
            // nhận thông báo gọn thay vì lỗi 500 kèm chi tiết máy chủ mail.
            this.logger.warn(`Không gửi được mail mời tới ${email}: ${(err as Error).message}`);
            if (hasAccount) return { invited: true, email, mailed: false };
            throw ApiError.BadRequest("error-mail-send-failed");
        }
        return { invited: true, email, mailed: true };
    }

    verify(token: string): InvitePayload {
        try {
            const payload = this.jwtService.verify<InvitePayload>(token, { secret: this.secret });
            if (payload.typ !== "workspace-invite") throw new Error("typ");
            return payload;
        } catch {
            throw ApiError.BadRequest("error-invite-invalid");
        }
    }

    /** Thông tin cho trang /invite trước khi đăng nhập. */
    async describe(token: string) {
        const payload = this.verify(token);
        const { inviterName, workspaceName } = await this.mailContext(payload.by, payload.ws);
        return { workspaceName, inviterName, email: payload.email, role: payload.role };
    }

    /** Nhận lời mời: email của tài khoản phải trùng email được mời. */
    async accept(userId: string, token: string) {
        const payload = this.verify(token);
        const user = await this.userById(userId);
        if ((user?.email ?? "").trim().toLowerCase() !== payload.email) {
            throw ApiError.Forbidden("error-invite-email-mismatch");
        }
        const existing = await this.workspaceMemberService.getOne(null, {
            workspaceId: payload.ws,
            userId,
        });
        if (!existing) {
            await this.workspaceMemberService.create(null, {
                workspaceId: payload.ws,
                userId,
                role: payload.role,
                status: WorkspaceMemberStatus.ACTIVE,
                joinedAt: new Date(),
            });
        } else if (existing.status === WorkspaceMemberStatus.DISABLED) {
            // Bị vô hiệu hoá thì link mời cũ không mở lại được: admin phải mở lại.
            throw ApiError.Forbidden("error-member-disabled");
        } else if (existing.status === WorkspaceMemberStatus.INVITED) {
            await this.workspaceMemberService.updateById(null, existing._id, {
                status: WorkspaceMemberStatus.ACTIVE,
                joinedAt: new Date(),
            });
        }
        const workspace = await this.workspaceService.getById(null, payload.ws);
        return { workspaceId: payload.ws, workspaceName: workspace?.name, role: existing?.role ?? payload.role };
    }
}
