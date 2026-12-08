import { Inject, Injectable } from "@nestjs/common";
import {
    TASK_SYNC_CONFIG,
    TaskSyncConfig,
    TrelloConfig,
} from "../common/config";
import { hasMarkerLine } from "../common/format";
import {
    matchStatusLists,
    STATUS_LIST_NAMES,
    TaskStatus,
    TrelloAction,
    TrelloCardState,
} from "../common/trello-sync";
import { ProviderError, shortDetail } from "../common/provider-error";
import { HttpClient, HttpRequestOptions } from "./http-client.service";

const TRELLO_API = "https://api.trello.com/1";

export interface TrelloCard {
    id: string;
    name: string;
    desc?: string;
    url?: string;
    shortUrl?: string;
}

interface TrelloList {
    id: string;
    name: string;
}

export interface StatusLists {
    boardId: string;
    lists: Partial<Record<TaskStatus, string>>;
}

const CARD_FIELDS = "name,desc,due,dueComplete,idList,closed";

export interface CreateTrelloCardInput {
    listId: string;
    name: string;
    desc: string;
    due?: string;
}

/** Gọi Trello REST API. Key/token đi trên query string nên không bao giờ log URL. */
@Injectable()
export class TrelloClient {
    /** Giữ promise thay vì giá trị: hai tin đến cùng lúc không tạo hai list. */
    private listIdPromise?: Promise<string>;
    private statusListsPromise?: Promise<StatusLists>;

    constructor(
        private readonly http: HttpClient,
        @Inject(TASK_SYNC_CONFIG) private readonly config: TaskSyncConfig,
    ) {}

    /**
     * List nhận thẻ: TRELLO_LIST_ID nếu có, không thì tìm list theo tên trên
     * TRELLO_BOARD_ID, chưa có thì tạo.
     */
    resolveListId(): Promise<string> {
        const cfg = this.requireConfig();
        if (cfg.listId) {
            return Promise.resolve(cfg.listId);
        }
        if (!cfg.boardId) {
            return Promise.reject(
                new ProviderError(
                    "Chưa cấu hình TRELLO_LIST_ID hoặc TRELLO_BOARD_ID nên không biết đặt thẻ vào đâu",
                ),
            );
        }
        this.listIdPromise ??= this.findOrCreateList(cfg).catch((err) => {
            // Lỗi thì lần sau tra lại, không giữ promise hỏng.
            this.listIdPromise = undefined;
            throw err;
        });
        return this.listIdPromise;
    }

    /** Tìm thẻ đã tạo cho công việc này qua dòng đánh dấu trong mô tả. */
    async findCardByMarker(
        listId: string,
        marker: string,
    ): Promise<TrelloCard | null> {
        const cards = await this.call<TrelloCard[]>(`/lists/${listId}/cards`, {
            query: { fields: "name,desc,url,shortUrl" },
        });
        return (
            (cards ?? []).find((card) => hasMarkerLine(card.desc, marker)) ??
            null
        );
    }

    createCard(input: CreateTrelloCardInput): Promise<TrelloCard> {
        // Mô tả đi trong body JSON: có thể dài, không nên nhét vào URL.
        return this.call<TrelloCard>("/cards", {
            method: "POST",
            body: {
                idList: input.listId,
                name: input.name,
                desc: input.desc,
                pos: "top",
                ...(input.due ? { due: input.due } : {}),
            },
        });
    }

    /** Thẻ hiện tại; thẻ đã bị xoá hẳn thì null. */
    async getCard(cardId: string): Promise<TrelloCardState | null> {
        try {
            return await this.call<TrelloCardState>(`/cards/${cardId}`, {
                query: { fields: CARD_FIELDS },
            });
        } catch (err) {
            if (err instanceof ProviderError && err.status === 404) {
                return null;
            }
            throw err;
        }
    }

    updateCard(
        cardId: string,
        update: Record<string, unknown>,
    ): Promise<TrelloCardState> {
        return this.call<TrelloCardState>(`/cards/${cardId}`, {
            method: "PUT",
            body: update,
        });
    }

    /**
     * Hoạt động updateCard trên board, cũ trước mới sau. `since` là ID hoạt động
     * (lấy các hoạt động sau nó) hoặc mốc thời gian ISO.
     */
    async boardActions(
        boardId: string,
        options: { since?: string; limit?: number } = {},
    ): Promise<TrelloAction[]> {
        const actions = await this.call<TrelloAction[]>(
            `/boards/${boardId}/actions`,
            {
                query: {
                    filter: "updateCard",
                    limit: options.limit ?? 1000,
                    fields: "type,date,data,idMemberCreator",
                    memberCreator_fields: "fullName,username",
                    ...(options.since ? { since: options.since } : {}),
                },
            },
        );
        // Trello trả mới trước; `since` không gồm chính hoạt động đó nhưng lọc cho chắc.
        return (actions ?? []).filter((a) => a.id !== options.since).reverse();
    }

    /**
     * Cột của từng trạng thái trên board: list nhận thẻ là "todo", các cột còn
     * lại tìm theo tên, chưa có thì tạo (In Progress, Blocked, Done).
     */
    resolveStatusLists(): Promise<StatusLists> {
        this.statusListsPromise ??= this.findOrCreateStatusLists().catch(
            (err) => {
                this.statusListsPromise = undefined;
                throw err;
            },
        );
        return this.statusListsPromise;
    }

    /** Quên các cột đã tra (người dùng đổi tên/xoá list): lần sau tra lại. */
    forgetStatusLists() {
        this.statusListsPromise = undefined;
    }

    private async findOrCreateStatusLists(): Promise<StatusLists> {
        const cfg = this.requireConfig();
        const intakeListId = await this.resolveListId();
        const boardId =
            cfg.boardId ??
            (
                await this.call<{ idBoard: string }>(`/lists/${intakeListId}`, {
                    query: { fields: "idBoard" },
                })
            ).idBoard;
        const open = await this.call<TrelloList[]>(`/boards/${boardId}/lists`, {
            query: { filter: "open", fields: "name" },
        });
        const lists = matchStatusLists(open ?? [], intakeListId);
        for (const [status, name] of Object.entries(STATUS_LIST_NAMES)) {
            if (!lists[status as TaskStatus]) {
                const created = await this.call<TrelloList>("/lists", {
                    method: "POST",
                    body: { name, idBoard: boardId, pos: "bottom" },
                });
                lists[status as TaskStatus] = created.id;
            }
        }
        return { boardId, lists };
    }

    private async findOrCreateList(cfg: TrelloConfig): Promise<string> {
        const lists = await this.call<TrelloList[]>(
            `/boards/${cfg.boardId}/lists`,
            { query: { filter: "open", fields: "name" } },
        );
        const found = (lists ?? []).find(
            (list) => list.name?.trim() === cfg.listName,
        );
        if (found) {
            return found.id;
        }
        const created = await this.call<TrelloList>("/lists", {
            method: "POST",
            body: { name: cfg.listName, idBoard: cfg.boardId, pos: "top" },
        });
        return created.id;
    }

    private async call<T>(
        path: string,
        options: HttpRequestOptions = {},
    ): Promise<T> {
        const cfg = this.requireConfig();
        const method = options.method ?? "GET";
        const res = await this.http.request<T>(`${TRELLO_API}${path}`, {
            ...options,
            method,
            query: { ...options.query, key: cfg.apiKey, token: cfg.token },
        });
        if (!res.ok) {
            throw new ProviderError(
                `Trello trả lỗi ${res.status} (${method} ${path}): ${shortDetail(res.data)}`,
                res.status,
            );
        }
        return res.data;
    }

    private requireConfig(): TrelloConfig {
        if (!this.config.trello) {
            throw new ProviderError("Chưa cấu hình Trello");
        }
        return this.config.trello;
    }
}
