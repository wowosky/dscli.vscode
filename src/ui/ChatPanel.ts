/**
 * 聊天面板组件 - 通过 dscli CLI 与 DeepSeek 交互
 *
 * 每个 ChatPanel 实例绑定一个固定的项目目录 (cwd)。
 * 多实例管理由 ChatPanelManager 负责。
 *
 * HTML/CSS/JS 模板位于 media/chatPanel.html，通过 fs.readFileSync 加载。
 */
import * as vscode from 'vscode';
import * as child_process from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { logger } from '../utils/logger';
import { ProcessService } from '../services/ProcessService';
import { ConfigService } from '../services/ConfigService';
import { SecretService } from '../services/SecretService';
import { resolveEditorValue } from '../utils/env';

export interface ChatMessage {
    id: string;
    role: 'user' | 'assistant' | 'system';
    content: string;
    timestamp: Date;
    isStreaming?: boolean;
    isError?: boolean;
}

/**
 * 从 `dscli project list` 输出中解析当前项目（带 → 标记的行）的维护者名。
 * 维护者格式：中文名(EnglishName, ID)；无分配时返回空字符串。
 */
export function parseMaintainerFromProjectList(stdout: string): string {
    // 当前项目行带 → 标记（dscli 在 cwd 下运行时保证该行存在）
    const line = stdout.split('\n').find(l => l.includes('→'));
    if (!line) {
        return '';
    }
    // 匹配 "名字(EnglishName, ID)" — 取最后一个符合格式的括号组
    const regex = /\(([^,()]+), (\d+)\)/g;
    let m: RegExpExecArray | null;
    let last: RegExpExecArray | null = null;
    while ((m = regex.exec(line)) !== null) {
        last = m;
    }
    if (!last) {
        return '';
    }
    // 优先取括号前紧邻的中文名；没有则用英文名
    const before = line.slice(0, last.index);
    const cn = before.match(/([\u4e00-\u9fff]+)\s*$/);
    return cn ? cn[1] : last[1];
}

/**
 * 从 `dscli project list --json` 输出中解析当前项目（is_current: true）的维护者名。
 * 字段：maintainer_cn / maintainer_en；无当前项目或无维护者时返回空字符串。
 * 防御性处理：容忍输出中混入的日志噪声行（如 mcphub WARN）——
 * 数组起点用 `[` 后跟空白/`{`/`"`/`[`/数字 判定，避免误匹配 `[WARN]` 这类日志标签。
 */
export function parseMaintainerFromProjectListJson(jsonText: string): string {
    const startMatch = jsonText.search(/\[\s*[{["\d-]/);
    if (startMatch === -1) {
        return '';
    }
    const end = jsonText.lastIndexOf(']');
    if (end === -1 || end <= startMatch) {
        return '';
    }
    let entries: Array<Record<string, unknown>>;
    try {
        entries = JSON.parse(jsonText.slice(startMatch, end + 1));
    } catch {
        return '';
    }
    const current = entries.find(e => e && e.is_current === true);
    if (!current) {
        return '';
    }
    const cn = typeof current.maintainer_cn === 'string' ? current.maintainer_cn : '';
    const en = typeof current.maintainer_en === 'string' ? current.maintainer_en : '';
    return (cn || en).trim();
}

// ---------------------------------------------------------------------------
export class ChatPanel {
    // 历史消息 UI 每页展示条数
    private static readonly HISTORY_PAGE_SIZE = 20;
    // 首次加载的最近消息窗口（有界，避免超大历史一次性拉取导致 maxBuffer 溢出）
    private static readonly HISTORY_INITIAL_SIZE = 50;
    // 单次请求窗口上限（20000 条 × ~3KB ≈ 60MB，远低于 200MB maxBuffer）
    private static readonly HISTORY_MAX_SIZE = 20000;
    // execFile stdout 缓冲上限（容纳最大窗口 + JSON 转义膨胀）
    private static readonly HISTORY_MAX_BUFFER = 200 * 1024 * 1024;
    // 历史加载超时
    private static readonly HISTORY_TIMEOUT = 30000;

    // 依赖注入
    private panel: vscode.WebviewPanel | null = null;
    private processService: ProcessService;
    private configService: ConfigService;
    private secretService: SecretService;
    private extensionUri: vscode.Uri;

    // 状态
    private currentMessages: ChatMessage[] = [];
    private messageCounter = 0;
    private currentProcessId: string | null = null;
    private isInterrupted = false;

    // 历史消息分页
    private allHistoryMessages: ChatMessage[] = [];   // 已从 dscli 加载的历史（升序：旧→新）
    private historyEndIdx = 0;                         // 已展示的消息数（从末尾计数）
    private currentHistorySize = 0;                    // 已请求的最大 histsize 窗口
    private hasMoreInDscli = false;                    // dscli 中是否还有比当前窗口更早的消息
    private isLoadingMoreHistory = false;              // 加载更多进行中（防并发）

    // 流式输出缓冲
    private streamBuffer = '';
    private streamMessageId: string | null = null;

    // dispose 回调 — ChatPanelManager 注册清理用
    private onDisposeHandlers: Array<() => void> = [];

    // 面板标识（不可变）
    private readonly _cwd: string;
    private readonly _projectName: string;

    constructor(
        processService: ProcessService,
        configService: ConfigService,
        secretService: SecretService,
        extensionUri: vscode.Uri,
        cwd: string,
    ) {
        this.processService = processService;
        this.configService = configService;
        this.secretService = secretService;
        this.extensionUri = extensionUri;
        this._cwd = cwd;
        this._projectName = path.basename(cwd);

        logger.debug('ChatPanel 创建', { cwd, projectName: this._projectName });
    }

    /** 当前面板绑定的项目目录（不可变） */
    get cwd(): string { return this._cwd; }

    /** 当前面板绑定的项目名（基于目录名的 basename） */
    get projectName(): string { return this._projectName; }

    /** 获取当前消息列表（副本） */
    getMessages(): ChatMessage[] {
        return [...this.currentMessages];
    }

    /** 当前是否有正在处理的 dscli 进程 */
    get isProcessing(): boolean {
        return this.currentProcessId !== null;
    }

    /**
     * 中断当前处理进程。
     * 安全 — 无可中断进程时不产生副作用。
     */
    interrupt(): void {
        this.interruptProcess();
        this.addMessage('system', '⏹ 已中断', false, false);
    }

    /**
     * 创建并显示（或 reveal）WebviewPanel。
     */
    show(): vscode.WebviewPanel {
        if (this.panel) {
            this.panel.reveal();
            return this.panel;
        }

        this.panel = vscode.window.createWebviewPanel(
            'dscliChat',
            `dscli: ${this._projectName}`,
            vscode.ViewColumn.Beside,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                // 不加 localResourceRoots，默认允许全部本地资源
                // 当前不需要加载本地图片/字体
            },
        );

        this.panel.webview.html = this.getHtml();
        this.setupMessageHandler();

        this.panel.onDidDispose(() => {
            this.panel = null;
            this.interruptProcess();
            this.notifyDispose();
        });

        // 发送初始工作目录，加载历史聊天记录（如有历史则不显示欢迎消息）
        setTimeout(async () => {
            this.broadcastCwd();

            // 从 dscli 数据库加载当前项目的聊天历史
            const historyResult = await this.loadHistoryFromDscli();

            // 只有确认为空历史时才显示欢迎消息；
            // 加载失败时已显示错误提示，避免用户误以为历史丢失
            if (historyResult === 'empty') {
                const hasApiKey = !!(await this.secretService.getApiKey());
                // 名字解析优先级：VS Code 配置 agentName > 项目维护者名（dscli project list）
                const configuredName = this.configService.getConfig().agentName;
                const agentName = configuredName || await this.resolveMaintainerName();

                // 方案 D: 显示 agent name + 项目信息 + API Key 提示
                let welcome = agentName
                    ? `👋 你好！我是 **${agentName}**，你的 AI 搭档 🤝`
                    : `👋 你好！我是你的 AI 搭档 🤝`;
                if (this._projectName) {
                    welcome += `\n当前在项目 **${this._projectName}** 工作`;
                }
                if (!hasApiKey) {
                    welcome += '\n\n💡 提示：先用命令面板 (Cmd+Shift+P) 执行 **dscli: Set API Key** 配置 API Key。\n\nAPI Key 全局存储，只需设置一次即可在所有项目中使用。';
                }

                this.postMessage('addMessage', {
                    role: 'system',
                    content: welcome,
                    isStreaming: false,
                    isError: false,
                });
            }
        }, 200);


        return this.panel;
    }

    /**
     * 仅 reveal 已有面板，不创建。
     */
    reveal(): void {
        if (this.panel) {
            this.panel.reveal();
        }
    }

    /**
     * 从 dscli 数据库加载当前项目的聊天历史记录。
     *
     * 采用有界窗口策略：首次只请求最近 HISTORY_INITIAL_SIZE 条，
     * 用户向上滚动时按需扩大窗口（翻倍请求，见 handleLoadMoreHistory），
     * 避免超大历史（数万条消息、>50MB）一次性拉取导致 maxBuffer 溢出。
     *
     * @returns 'loaded' — 有历史且已展示；'empty' — 确认为空历史；'error' — 加载失败
     */
    private async loadHistoryFromDscli(): Promise<'loaded' | 'empty' | 'error'> {
        try {
            const raw = await this.fetchHistory(ChatPanel.HISTORY_INITIAL_SIZE);
            const parsed = this.parseHistory(raw, ChatPanel.HISTORY_INITIAL_SIZE);
            if (parsed.length === 0) {
                return 'empty';
            }

            this.allHistoryMessages = parsed;
            this.currentHistorySize = ChatPanel.HISTORY_INITIAL_SIZE;
            // dscli 实际返回 min(total, histsize+2) 条：>= histsize+1 说明窗口外还有更早的消息
            this.hasMoreInDscli = raw.length >= ChatPanel.HISTORY_INITIAL_SIZE + 1;

            // 只展示最后 HISTORY_PAGE_SIZE 条
            const pageSize = ChatPanel.HISTORY_PAGE_SIZE;
            const startIdx = Math.max(0, parsed.length - pageSize);
            this.historyEndIdx = parsed.length - startIdx; // 已展示的条数
            const toShow = parsed.slice(startIdx);

            // 添加历史消息统计提示
            const hasMore = (parsed.length - this.historyEndIdx > 0) || this.hasMoreInDscli;
            const infoLine = hasMore
                ? `📜 已加载 ${parsed.length} 条历史记录（向上滚动查看更多）`
                : `📜 已加载全部 ${parsed.length} 条历史记录`;

            const infoMsg: ChatMessage = {
                id: 'history_info',
                role: 'system',
                content: infoLine,
                timestamp: new Date(),
            };
            this.currentMessages.push(infoMsg);
            this.postMessage('addMessage', {
                role: 'system',
                content: infoLine,
                isStreaming: false,
                isError: false,
            });

            // 展示分页消息
            for (const chatMsg of toShow) {
                this.currentMessages.push(chatMsg);
                this.postMessage('addMessage', {
                    id: chatMsg.id,
                    role: chatMsg.role,
                    content: chatMsg.content,
                    isStreaming: false,
                    isError: false,
                });
            }

            // 通知前端是否有更多历史可加载
            this.postMessage('hasMoreHistory', { hasMore });

            logger.debug('加载历史记录', {
                total: parsed.length,
                displayed: toShow.length,
                hasMore,
                cwd: this._cwd,
            });

            return 'loaded';
        } catch (error: any) {
            // 加载失败绝不能静默忽略 — 用户会误以为历史丢失
            const msg = error instanceof Error ? error.message : String(error);
            logger.error('加载历史记录失败', { error: msg, cwd: this._cwd });
            this.postMessage('addMessage', {
                role: 'system',
                content: `⚠️ 历史记录加载失败：${msg}\n\n你的对话数据仍保存在 dscli 数据库中，并未丢失。请稍后重试。`,
                isStreaming: false,
                isError: true,
            });
            return 'error';
        }
    }

    /** 执行 dscli history list --json，返回原始消息数组（升序：旧→新） */
    private fetchHistory(histsize: number): Promise<Array<{
        id: number;
        role: string;
        content: string;
        reasoning_content?: string;
        created_at: string;
    }>> {
        const executablePath = this.configService.getConfig().executablePath;
        return new Promise((resolve, reject) => {
            child_process.execFile(
                executablePath,
                ['history', 'list', '--json', '--histsize', String(histsize)],
                {
                    cwd: this._cwd,
                    maxBuffer: ChatPanel.HISTORY_MAX_BUFFER,
                    timeout: ChatPanel.HISTORY_TIMEOUT,
                },
                (error, stdout, _stderr) => {
                    if (error) {
                        reject(error);
                        return;
                    }
                    try {
                        resolve(JSON.parse(stdout) as Array<{
                            id: number;
                            role: string;
                            content: string;
                            reasoning_content?: string;
                            created_at: string;
                        }>);
                    } catch (parseErr) {
                        reject(parseErr instanceof Error ? parseErr : new Error(String(parseErr)));
                    }
                },
            );
        });
    }

    /**
     * 解析并过滤 dscli 返回的原始消息。
     * 防御性截断到最近 histsize 条（dscli 实际返回 histsize+2，LIMIT 余量）。
     */
    private parseHistory(
        rawMessages: Array<{
            id: number;
            role: string;
            content: string;
            reasoning_content?: string;
            created_at: string;
        }>,
        histsize: number,
    ): ChatMessage[] {
        const all: ChatMessage[] = [];
        for (const msg of rawMessages) {
            // 跳过 tool 角色的内部消息（工具调用结果）
            if (msg.role === 'tool') {
                continue;
            }

            // 跳过空内容（纯工具调用 assistant 消息）
            const content = msg.content || msg.reasoning_content || '';
            if (!content.trim()) {
                continue;
            }

            // 校验角色有效性
            const role = (msg.role === 'assistant' || msg.role === 'user' || msg.role === 'system')
                ? msg.role : 'system';

            all.push({
                id: `hist_${msg.id}`,
                role: role as ChatMessage['role'],
                content,
                timestamp: new Date(msg.created_at),
                isStreaming: false,
                isError: false,
            });
        }
        return all.slice(-histsize);
    }

    /**
     * 处理前端 scroll-to-top 请求，加载更早的历史消息。
     * 优先从内存中已加载的窗口取（每页 HISTORY_PAGE_SIZE 条，无需请求 dscli）；
     * 内存耗尽时向 dscli 翻倍扩大请求窗口（有界渐进加载，避免大历史一次性拉取）。
     */
    private async handleLoadMoreHistory(): Promise<void> {
        if (this.isLoadingMoreHistory) {
            return;
        }
        this.isLoadingMoreHistory = true;
        try {
            // 1. 内存中还有未展示的已加载消息 → 直接提供
            const remaining = this.allHistoryMessages.length - this.historyEndIdx;
            if (remaining > 0) {
                const pageSize = ChatPanel.HISTORY_PAGE_SIZE;
                const batchSize = Math.min(pageSize, remaining);
                const endIdx = this.allHistoryMessages.length - this.historyEndIdx;
                const startIdx = Math.max(0, endIdx - batchSize);
                const batch = this.allHistoryMessages.slice(startIdx, endIdx);
                this.historyEndIdx += batchSize;

                // 构建要发送的消息列表（chronological order，前端会正确 prepend）
                const messages = batch.map(msg => ({
                    id: msg.id,
                    role: msg.role,
                    content: msg.content,
                    timestamp: msg.timestamp.toISOString(),
                    isStreaming: false,
                    isError: false,
                }));

                // 更新 currentMessages（插入到最前面）
                this.currentMessages.unshift(...batch);
                this.postMessage('prependMessages', { messages });

                const stillHidden = this.allHistoryMessages.length - this.historyEndIdx;
                this.postMessage('hasMoreHistory', { hasMore: stillHidden > 0 || this.hasMoreInDscli });
                logger.debug('加载更多历史（内存）', {
                    batchSize: batch.length,
                    remaining: stillHidden,
                    cwd: this._cwd,
                });
                return;
            }

            // 2. 内存耗尽 → 扩大窗口重新请求（翻倍，有界）
            if (this.currentHistorySize >= ChatPanel.HISTORY_MAX_SIZE) {
                // 已达到窗口上限，停止加载
                this.postMessage('hasMoreHistory', { hasMore: false });
                return;
            }
            const nextSize = Math.min(this.currentHistorySize * 2, ChatPanel.HISTORY_MAX_SIZE);
            const raw = await this.fetchHistory(nextSize);
            const parsed = this.parseHistory(raw, nextSize);

            // 合并：新请求是更大窗口，新增部分为更旧的消息（保持升序：旧→新）
            const existingIds = new Set(this.allHistoryMessages.map(m => m.id));
            const newOnes = parsed.filter(m => !existingIds.has(m.id));
            if (newOnes.length > 0) {
                this.allHistoryMessages = [...newOnes, ...this.allHistoryMessages];
            }
            this.currentHistorySize = nextSize;
            this.hasMoreInDscli = raw.length >= nextSize + 1;

            // 立即展示一页新消息，其余留在内存等下一次滚动
            let displayed = 0;
            if (newOnes.length > 0) {
                const pageSize = ChatPanel.HISTORY_PAGE_SIZE;
                const batchSize = Math.min(pageSize, newOnes.length);
                const batch = newOnes.slice(newOnes.length - batchSize);
                this.historyEndIdx += batchSize;
                displayed = batch.length;

                const messages = batch.map(msg => ({
                    id: msg.id,
                    role: msg.role,
                    content: msg.content,
                    timestamp: msg.timestamp.toISOString(),
                    isStreaming: false,
                    isError: false,
                }));
                this.currentMessages.unshift(...batch);
                this.postMessage('prependMessages', { messages });
            }

            const stillHidden = this.allHistoryMessages.length - this.historyEndIdx;
            this.postMessage('hasMoreHistory', { hasMore: stillHidden > 0 || this.hasMoreInDscli });

            logger.debug('加载更多历史（扩大窗口）', {
                batchSize: displayed,
                windowSize: nextSize,
                stillHidden,
                cwd: this._cwd,
            });
        } catch (error: any) {
            const msg = error instanceof Error ? error.message : String(error);
            logger.error('加载更多历史失败', { error: msg, cwd: this._cwd });
            this.postMessage('addMessage', {
                role: 'system',
                content: `⚠️ 加载更多历史失败：${msg}`,
                isStreaming: false,
                isError: true,
            });
            // 保持 hasMoreHistory 不变，用户可再次滚动重试
        } finally {
            this.isLoadingMoreHistory = false;
        }
    }

    /**
     * 通过 `dscli project list` 查询当前项目分配的维护者名。
     * 优先使用 --json（dscli PR #18+，机器可读，is_current 标记当前项目）。
     * 兼容旧版 dscli：
     *   - 不识别 --json flag → 命令失败 → 回退重新以文本模式执行
     *   - 忽略未知 flag 仍输出文本表格 → 直接复用本次输出解析，避免重复执行
     * 全部失败时返回空字符串（调用方回退到配置或无名欢迎语）。
     */
    private async resolveMaintainerName(): Promise<string> {
        const executablePath = this.configService.getConfig().executablePath;
        // 新路径：--json 输出
        try {
            const jsonOut = await this.runProjectList(executablePath, ['--json', '--no-color']);
            if (jsonOut.trimStart().startsWith('[')) {
                return parseMaintainerFromProjectListJson(jsonOut);
            }
            // 旧版 dscli 忽略未知 flag 仍输出文本表格 → 直接解析本次输出
            logger.debug('--json 输出非 JSON，按文本表格解析', { cwd: this._cwd });
            return parseMaintainerFromProjectList(jsonOut);
        } catch (error: any) {
            logger.debug('--json 模式不可用（旧版 dscli），回退文本解析', {
                error: error?.message,
                cwd: this._cwd,
            });
        }
        // 回退路径：重新以文本模式执行
        try {
            const textOut = await this.runProjectList(executablePath, ['--no-color']);
            return parseMaintainerFromProjectList(textOut);
        } catch (error: any) {
            logger.debug('获取项目维护者失败，使用配置的 agentName 或无名欢迎语', {
                error: error?.message,
                cwd: this._cwd,
            });
            return '';
        }
    }

    /**
     * 运行 `dscli project list` 并返回 stdout。
     * @param extraArgs 追加到 `project list` 之后的参数（如 --json）
     */
    private runProjectList(executablePath: string, extraArgs: string[]): Promise<string> {
        return new Promise<string>((resolve, reject) => {
            child_process.execFile(
                executablePath,
                ['project', 'list', ...extraArgs],
                {
                    cwd: this._cwd,
                    maxBuffer: 1024 * 1024,
                    timeout: 10000,
                },
                (error, stdout, _stderr) => {
                    if (error) {
                        reject(error);
                        return;
                    }
                    resolve(stdout);
                },
            );
        });
    }

    /**
     * 发送用户消息（由外部调用，如 analyzeFile）。
     */
    sendUserMessage(content: string): void {
        this.handleUserMessage(content);
    }

    /**
     * 注册 dispose 回调。ChatPanelManager 使用此机制自动清理。
     */
    onDidDispose(handler: () => void): void {
        this.onDisposeHandlers.push(handler);
    }

    /**
     * 释放资源。
     */
    dispose(): void {
        this.interruptProcess();
        if (this.panel) {
            this.panel.dispose();
            this.panel = null;
        }
        this.currentMessages = [];
        this.allHistoryMessages = [];
        this.historyEndIdx = 0;
        // 无论 WebviewPanel 是否已创建，都要通知 dispose 回调
        this.notifyDispose();
        this.onDisposeHandlers = [];
        logger.debug('ChatPanel 已释放', { cwd: this._cwd });
    }

    // -----------------------------------------------------------------------
    // 工作目录显示
    // -----------------------------------------------------------------------

    private broadcastCwd(): void {
        this.postMessage('setCwd', {
            path: this.formatCwdDisplay(this._cwd),
            fullPath: this._cwd,
        });
    }

    private formatCwdDisplay(fullPath: string): string {
        const home = os.homedir();
        if (fullPath === home) {
            return '~';
        }
        if (fullPath.startsWith(home + path.sep)) {
            return '~' + fullPath.slice(home.length);
        }
        return fullPath;
    }

    // -----------------------------------------------------------------------
    // 进程管理
    // -----------------------------------------------------------------------

    private interruptProcess(): void {
        if (this.currentProcessId) {
            this.isInterrupted = true;
            this.processService.killProcess(this.currentProcessId);
            this.currentProcessId = null;
        }
    }

    // -----------------------------------------------------------------------
    // 消息处理
    // -----------------------------------------------------------------------

    private async handleUserMessage(content: string): Promise<void> {
        if (!content.trim()) {
            return;
        }

        logger.info('处理用户消息', { content: content.slice(0, 100), cwd: this._cwd });

        const apiKey = await this.secretService.getApiKey();
        if (!apiKey) {
            this.addMessage(
                'system',
                '⛔️ 未配置 API Key。请先执行命令 **dscli: Set API Key** 配置 DEEPSEEK_API_KEY。',
                false,
                true,
            );
            return;
        }

        const { executablePath, streaming } = this.configService.getConfig();

        this.postMessage('setStatus', { content: '⏳ 正在思考...' });

        this.streamBuffer = '';
        this.streamMessageId = null;
        this.isInterrupted = false;

        const startTime = Date.now();
        let timerId: NodeJS.Timeout | null = setInterval(() => {
            const elapsed = Math.floor((Date.now() - startTime) / 1000);
            this.postMessage('setStatus', { content: `⏳ 正在思考... (${elapsed}s)` });
        }, 1000);
        try {
            // 构建子进程环境：自动注入 EDITOR + API Key
            //
            // ⚠️ process.env.PATH 已在 extension 激活阶段一次性设置（setupProcessEnv），
            //    不在每次消息处理时修改全局 PATH，避免并发消息的竞态条件。
            const env: NodeJS.ProcessEnv = { DEEPSEEK_API_KEY: apiKey };
            const editorVal = resolveEditorValue(vscode.env.appRoot);
            if (editorVal) {
                env.EDITOR = editorVal;

                logger.info('AskUser: 已设置 EDITOR', { editor: editorVal });
            } else {
                logger.debug('AskUser: code CLI 不可用，留空 EDITOR 由 Go 后端回退');
            }

            this.currentProcessId = await this.processService.createProcess({
                command: executablePath,
                args: ['chat'],
                cwd: this._cwd,
                input: content,
                env,
                onData: (data: string) => {
                    this.handleStreamData(data, streaming);
                },
                onError: (error: string) => {
                    logger.warn('dscli stderr', { error });
                },
                onExit: (code: number | null) => {
                    if (timerId) {
                        clearInterval(timerId);
                        timerId = null;
                    }
                    this.postMessage('setStatus', { content: '' });

                    if (this.isInterrupted) {
                        // 用户主动停止 — 已由 interrupt 处理，跳过错误提示
                    } else if (code !== 0 && !this.streamBuffer) {
                        this.addMessage('system', `dscli 进程异常退出 (code: ${code})`, false, true);
                    } else if (this.streamBuffer) {
                        if (streaming) {
                            this.finalizeStreamMessage();
                        } else {
                            const content = this.streamBuffer;
                            this.streamBuffer = '';
                            this.streamMessageId = null;
                            this.addMessage('assistant', content, false, false);
                        }
                    } else {
                        this.addMessage('assistant', '（无响应）', false, true);
                    }
                    this.currentProcessId = null;
                    this.isInterrupted = false;
                },
            });
        } catch (error: unknown) {
            if (timerId) {
                clearInterval(timerId);
                timerId = null;
            }
            this.postMessage('setStatus', { content: '' });
            const msg = error instanceof Error ? error.message : String(error);
            this.addMessage(
                'system',
                `启动 dscli 失败: ${msg}\n\n请确认：\n1. dscli 已安装\n2. 路径配置正确 (设置 > dscli.executablePath)\n3. API Key 有效`,
                false,
                true,
            );
            logger.error('启动 dscli 失败', error);
        }
    }

    private handleStreamData(data: string, streaming: boolean): void {
        // 去除前导空白和思考标记（DeepSeek 输出前会带 \n 和 . 字符）
        if (!this.streamMessageId) {
            data = data.replace(/^[\s.]+/, '');
            if (!data) {
                return;
            }
        }

        this.streamBuffer += data;

        if (!streaming) {
            // 非流式模式：只缓冲，不发送前端消息
            return;
        }

        // 流式模式：逐步发送增量更新到前端
        if (!this.streamMessageId) {
            this.streamMessageId = `msg_${Date.now()}_${this.messageCounter++}`;
            this.postMessage('addStreamMessage', {
                id: this.streamMessageId,
                role: 'assistant',
                content: this.streamBuffer,
            });
        } else {
            this.postMessage('updateStreamMessage', {
                id: this.streamMessageId,
                content: this.streamBuffer,
            });
        }
    }

    private finalizeStreamMessage(): void {
        if (this.streamMessageId) {
            this.postMessage('finalizeStreamMessage', {
                id: this.streamMessageId,
                content: this.streamBuffer,
            });
            this.currentMessages.push({
                id: this.streamMessageId,
                role: 'assistant',
                content: this.streamBuffer,
                timestamp: new Date(),
                isStreaming: false,
            });
        }
        this.streamBuffer = '';
        this.streamMessageId = null;
    }

    private addMessage(role: string, content: string, isStreaming = false, isError = false): void {
        const msg: ChatMessage = {
            id: `msg_${Date.now()}_${this.messageCounter++}`,
            role: role as ChatMessage['role'],
            content,
            timestamp: new Date(),
            isStreaming,
            isError,
        };
        this.currentMessages.push(msg);
        this.postMessage('addMessage', { role, content, isStreaming, isError });
    }

    private postMessage(command: string, data: Record<string, unknown>): void {
        if (this.panel) {
            this.panel.webview.postMessage({ command, ...data });
        }
    }

    // -----------------------------------------------------------------------
    // Webview 消息处理
    // -----------------------------------------------------------------------

    private setupMessageHandler(): void {
        if (!this.panel) {
            return;
        }

        this.panel.webview.onDidReceiveMessage(
            async (message) => {
                try {
                    switch (message.command) {
                        case 'sendMessage':
                            await this.handleUserMessage(message.content as string);
                            break;
                        case 'interrupt':
                            this.interruptProcess();
                            this.addMessage('system', '⏹ 已中断', false, false);
                            break;
                        case 'switchPanel':
                            // "切换"按钮现在触发面板导航
                            await vscode.commands.executeCommand('dscli.listChats');
                            break;
                        case 'loadMoreHistory':
                            await this.handleLoadMoreHistory();
                            break;
                    }
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    logger.error('ChatPanel 消息处理出错', { command: message.command, error: msg });
                    vscode.window.showErrorMessage(`ChatPanel 错误: ${msg}`);
                }
            },
            undefined,
            [],
        );
    }

    // -----------------------------------------------------------------------
    // dispose 通知
    // -----------------------------------------------------------------------

    private notifyDispose(): void {
        for (const handler of this.onDisposeHandlers) {
            try {
                handler();
            } catch (err) {
                logger.error('ChatPanel dispose 回调异常', err);
            }
        }
    }

    // -----------------------------------------------------------------------
    // HTML 生成
    // -----------------------------------------------------------------------

    private getHtml(): string {
        const nonce = crypto.randomBytes(16).toString('base64');
        const htmlPath = path.join(this.extensionUri.fsPath, 'media', 'chatPanel.html');
        const raw = fs.readFileSync(htmlPath, 'utf8');
        return raw.replace(/\{\{NONCE\}\}/g, nonce);
    }
}
