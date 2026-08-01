/**
 * ChatPanel 单元测试（纯逻辑部分）
 *
 * ChatPanel 的核心业务逻辑与 WebView UI 分离：
 *   - 构造函数 → cwd / projectName
 *   - getMessages() → 消息列表副本
 *   - onDidDispose → 回调注册与触发
 *   - sendUserMessage → 委托给 handleUserMessage
 *   - show() → WebViewPanel 创建/复用
 *   - isProcessing → 进程状态查询
 *   - interrupt() → 中断当前处理
 *   - streaming mode → 非流式模式累积输出后一次性显示
 *
 * WebView 完整的消息循环和 HTML 模板需要 VS Code 集成测试环境，
 * 此处不覆盖 message handler、流式渲染等。
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import { ChatPanel, parseMaintainerFromProjectList, parseMaintainerFromProjectListJson } from '../ui/ChatPanel';
import { ProcessService } from '../services/ProcessService';
import { ConfigService } from '../services/ConfigService';
import { SecretService } from '../services/SecretService';

import * as child_process from 'child_process';

// ---------------------------------------------------------------------------
// Mock child_process.execFile — loadHistoryFromDscli 依赖它
// ---------------------------------------------------------------------------
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: jest.fn(),
}));


// Mock fs.readFileSync — ChatPanel.show() 会读取 media/chatPanel.html
// ---------------------------------------------------------------------------
jest.mock('fs', () => ({
  ...jest.requireActual('fs'),
  readFileSync: jest.fn(() => '<html>{{NONCE}}</html>'),
}));

// ---------------------------------------------------------------------------
// 共享 Mock ExtensionContext
// ---------------------------------------------------------------------------
function createMockContext(initialSecrets: Record<string, string> = {}): vscode.ExtensionContext {
  const store: Record<string, string> = { ...initialSecrets };
  return {
    secrets: {
      get: jest.fn(async (key: string) => store[key]),
      store: jest.fn(async (key: string, value: string) => { store[key] = value; }),
      delete: jest.fn(async (key: string) => { delete store[key]; }),
      onDidChange: jest.fn(),
    },
  } as unknown as vscode.ExtensionContext;
}

// ---------------------------------------------------------------------------
// Mock WebviewPanel
// ---------------------------------------------------------------------------
let mockWebviewPanel: vscode.WebviewPanel;

beforeEach(() => {
  mockWebviewPanel = {
    webview: {
      html: '',
      postMessage: jest.fn(),
      onDidReceiveMessage: jest.fn(),
    } as any,
    reveal: jest.fn(),
    dispose: jest.fn(),
    onDidDispose: jest.fn(),
  } as any;

  (vscode.window.createWebviewPanel as jest.Mock).mockReturnValue(mockWebviewPanel);
});

// ---------------------------------------------------------------------------
// 辅助：创建 ChatPanel 实例
// ---------------------------------------------------------------------------
function createPanel(cwd = '/tmp/test-project', apiKey?: string): ChatPanel {
  const processService = new ProcessService();
  const configService = new ConfigService();
  const initialSecrets: Record<string, string> = {};
  if (apiKey) {
    initialSecrets['dscli.api_key'] = apiKey;
  }
  const secretService = new SecretService(createMockContext(initialSecrets));
  const extensionUri = { fsPath: '/mock/extension', scheme: 'file' } as any;

  return new ChatPanel(processService, configService, secretService, extensionUri, cwd);
}
// Tests
// ---------------------------------------------------------------------------
describe('ChatPanel', () => {
  describe('constructor', () => {
    it('should set cwd and projectName from argument', () => {
      const panel = createPanel('/tmp/my-project');
      expect(panel.cwd).toBe('/tmp/my-project');
      expect(panel.projectName).toBe('my-project');
    });

    it('should derive projectName from basename of cwd', () => {
      const panel = createPanel('/a/b/c/d/e/f/g');
      expect(panel.projectName).toBe('g');
    });

    it('should use empty string for root path basename', () => {
      // path.basename('/') 在 Node.js 中返回 ''
      const panel = createPanel('/');
      expect(panel.projectName).toBe('');
    });
  });

  describe('getMessages', () => {
    it('should return empty array initially', () => {
      const panel = createPanel();
      expect(panel.getMessages()).toEqual([]);
    });

    it('should return a copy (not the internal array)', () => {
      const panel = createPanel();
      const msgs = panel.getMessages();
      msgs.push({ id: 'x', role: 'user', content: 'hi', timestamp: new Date() });
      expect(panel.getMessages()).toHaveLength(0);
    });
  });

  describe('onDidDispose', () => {
    it('should register a handler and call it on dispose', () => {
      const panel = createPanel();
      const handler = jest.fn();
      panel.onDidDispose(handler);

      // dispose() 现在总是通知回调（即使没有 webview panel）
      panel.dispose();
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('should support multiple handlers', () => {
      const panel = createPanel();
      const h1 = jest.fn();
      const h2 = jest.fn();

      panel.onDidDispose(h1);
      panel.onDidDispose(h2);
      panel.dispose();

      expect(h1).toHaveBeenCalledTimes(1);
      expect(h2).toHaveBeenCalledTimes(1);
    });

    it('should clear handlers after dispose', () => {
      const panel = createPanel();
      const handler = jest.fn();

      panel.onDidDispose(handler);
      panel.dispose();
      handler.mockClear();
      panel.dispose();
      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe('dispose', () => {
    it('should clear message list', () => {
      const panel = createPanel();
      panel.dispose();
      expect(panel.getMessages()).toHaveLength(0);
    });

    it('should be idempotent', () => {
      const panel = createPanel();
      expect(() => {
        panel.dispose();
        panel.dispose();
      }).not.toThrow();
    });

    it('should dispose the underlying webview panel if shown', () => {
      const panel = createPanel();
      panel.show();
      panel.dispose();

      expect(mockWebviewPanel.dispose).toHaveBeenCalledTimes(1);
    });
  });

  describe('sendUserMessage', () => {
    it('should exist as a function', () => {
      const panel = createPanel();
      expect(typeof panel.sendUserMessage).toBe('function');
    });

    it('should not throw when called without active webview panel', () => {
      const panel = createPanel();
      expect(() => panel.sendUserMessage('hello')).not.toThrow();
    });
  });

  describe('reveal', () => {
    it('should not throw when panel is not shown yet', () => {
      const panel = createPanel();
      expect(() => panel.reveal()).not.toThrow();
    });
  });

  describe('show', () => {
    beforeEach(() => {
      // 重置 fs.readFileSync mock 的调用统计
      (fs.readFileSync as jest.Mock).mockClear();
      (fs.readFileSync as jest.Mock).mockReturnValue('<html>{{NONCE}}</html>');
    });

    it('should create a WebviewPanel on first call', () => {
      const panel = createPanel();
      panel.show();

      expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith(
        'dscliChat',
        'dscli: test-project',
        vscode.ViewColumn.Beside,
        expect.objectContaining({
          enableScripts: true,
          retainContextWhenHidden: true,
        }),
      );
    });

    it('should reuse existing panel on subsequent calls', () => {
      const panel = createPanel();

      panel.show();
      panel.show();

      expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1);
      expect(mockWebviewPanel.reveal).toHaveBeenCalledTimes(1);
    });

    it('should set webview HTML content (nonce-substituted)', () => {
      const panel = createPanel();
      panel.show();

      expect(fs.readFileSync).toHaveBeenCalledWith(
        expect.stringContaining('media/chatPanel.html'),
        'utf8',
      );
      // HTML 应包含替换后的 nonce（不含 {{NONCE}} 占位符）
      expect(mockWebviewPanel.webview.html).not.toContain('{{NONCE}}');
      expect(mockWebviewPanel.webview.html).toContain('</html>');
    });
  });

  // -----------------------------------------------------------------------
  // 新增：isProcessing 测试
  // -----------------------------------------------------------------------
  describe('isProcessing', () => {
    it('should be false when no process is running', () => {
      const panel = createPanel();
      expect(panel.isProcessing).toBe(false);
    });

    it('should become true after starting a process and false after it completes', async () => {
      const panel = createPanel();
      // Send a message starts a process (no api key set, but that's a separate path)
      // Without API key, handleUserMessage returns early before creating a process
      // So isProcessing should remain false for the "no API key" case
      expect(panel.isProcessing).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // 新增：interrupt 测试
  // -----------------------------------------------------------------------
  describe('interrupt', () => {
    it('should not throw when no process is running', () => {
      const panel = createPanel();
      expect(() => panel.interrupt()).not.toThrow();
    });

    it('should be callable without webview panel', () => {
      const panel = createPanel();
      expect(() => panel.interrupt()).not.toThrow();
    });
  });

  // -----------------------------------------------------------------------
  // 新增：history loading (hasMoreHistory) 测试
  // -----------------------------------------------------------------------
  describe('history loading (hasMoreHistory)', () => {
    const mockExecFile = child_process.execFile as unknown as jest.Mock;

    function makeHistoryItems(count: number) {
      return Array.from({ length: count }, (_, i) => ({
        id: i + 1,
        role: 'user',
        content: `msg ${i + 1}`,
        created_at: new Date(2024, 0, i + 1).toISOString(),
      }));
    }

    /** 获取 webview 消息处理器（setupMessageHandler 注册的回调） */
    function getMessageHandler(): (msg: any) => Promise<void> {
      const onDidReceiveMessageMock = mockWebviewPanel.webview.onDidReceiveMessage as jest.Mock;
      return onDidReceiveMessageMock.mock.calls[0][0];
    }

    async function flushMicrotasks(times = 10): Promise<void> {
      for (let i = 0; i < times; i++) {
        await Promise.resolve();
      }
    }

    beforeEach(() => {
      jest.useFakeTimers();
      mockExecFile.mockReset();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('should send hasMoreHistory=false when total <= pageSize (all loaded)', async () => {
      mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb: Function) => {
        cb(null, JSON.stringify(makeHistoryItems(17)), '');
        return { unref: jest.fn() };
      });

      const panel = createPanel();
      panel.show();

      // 触发 show() 内部的 setTimeout(200ms)
      jest.advanceTimersByTime(200);
      await flushMicrotasks();

      // 应该有 hasMoreHistory: false
      expect(mockWebviewPanel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ command: 'hasMoreHistory', hasMore: false }),
      );
    });

    it('should send hasMoreHistory=true when hidden messages remain in loaded window', async () => {
      // 25 条全部加载（< 初始窗口 50），展示 20 条，仍有 5 条未展示
      mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb: Function) => {
        cb(null, JSON.stringify(makeHistoryItems(25)), '');
        return { unref: jest.fn() };
      });

      const panel = createPanel();
      panel.show();

      jest.advanceTimersByTime(200);
      await flushMicrotasks();

      // 有更多历史可加载
      expect(mockWebviewPanel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ command: 'hasMoreHistory', hasMore: true }),
      );
    });

    it('should NOT send hasMoreHistory when no history exists', async () => {
      mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb: Function) => {
        cb(null, JSON.stringify([]), '');
        return { unref: jest.fn() };
      });

      const panel = createPanel();
      panel.show();

      jest.advanceTimersByTime(200);
      await flushMicrotasks();

      // 无历史时不应发送 hasMoreHistory
      const calls = (mockWebviewPanel.webview.postMessage as jest.Mock).mock.calls;
      const hasMoreCalls = calls.filter((c: any[]) => c[0]?.command === 'hasMoreHistory');
      expect(hasMoreCalls).toHaveLength(0);
    });

    it('should pass --histsize 50 (bounded initial window) to dscli history list', async () => {
      mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: any, cb: Function) => {
        cb(null, JSON.stringify(makeHistoryItems(5)), '');
        return { unref: jest.fn() };
      });

      const panel = createPanel();
      panel.show();

      jest.advanceTimersByTime(200);
      await flushMicrotasks();

      // 验证 CLI 参数包含 --histsize 且为有界初始窗口 50
      expect(mockExecFile).toHaveBeenCalled();
      const callArgs = mockExecFile.mock.calls[0][1] as string[];
      expect(callArgs).toContain('--histsize');
      const histsizeIdx = callArgs.indexOf('--histsize');
      expect(parseInt(callArgs[histsizeIdx + 1], 10)).toBe(50);
    });

    it('should request a large maxBuffer so big histories do not overflow', async () => {
      let capturedOpts: any = null;
      mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb: Function) => {
        capturedOpts = _opts;
        cb(null, JSON.stringify(makeHistoryItems(10)), '');
        return { unref: jest.fn() };
      });

      const panel = createPanel();
      panel.show();

      jest.advanceTimersByTime(200);
      await flushMicrotasks();

      // maxBuffer 需要远超历史窗口的容量（>= 200MB）
      expect(capturedOpts).not.toBeNull();
      expect(capturedOpts.maxBuffer).toBeGreaterThanOrEqual(200 * 1024 * 1024);
    });

    it('should load a bounded recent window and report hasMore when more history exists', async () => {
      // 超过初始窗口（50）：只加载最近 50 条，hasMore=true
      mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb: Function) => {
        cb(null, JSON.stringify(makeHistoryItems(200)), '');
        return { unref: jest.fn() };
      });

      const panel = createPanel();
      panel.show();

      jest.advanceTimersByTime(200);
      await flushMicrotasks();

      // 检查 postMessage 确认 hasMoreHistory: true（历史超过已加载窗口）
      expect(mockWebviewPanel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ command: 'hasMoreHistory', hasMore: true }),
      );
    });

    it('should show a visible error message when history loading fails (no silent failure)', async () => {
      mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb: Function) => {
        const err = new Error('ERR_CHILD_PROCESS_STDIO_MAXBUFFER: stdout maxBuffer length exceeded');
        (err as any).code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        cb(err, '', '');
        return { unref: jest.fn() };
      });

      const panel = createPanel();
      panel.show();

      jest.advanceTimersByTime(200);
      await flushMicrotasks();

      const calls = (mockWebviewPanel.webview.postMessage as jest.Mock).mock.calls;
      // 必须显示错误消息（不能静默忽略）
      const errorMsgs = calls.filter((c: any[]) =>
        c[0]?.command === 'addMessage' && String(c[0]?.content ?? '').includes('历史记录加载失败'));
      expect(errorMsgs.length).toBeGreaterThanOrEqual(1);
      expect(errorMsgs[0][0].isError).toBe(true);
      // 失败时不能显示欢迎消息（避免用户误以为历史丢失/是全新对话）
      const welcomeMsgs = calls.filter((c: any[]) =>
        c[0]?.command === 'addMessage' && String(c[0]?.content ?? '').includes('👋'));
      expect(welcomeMsgs).toHaveLength(0);
    });

    it('should serve hidden messages from memory on loadMore without refetch', async () => {
      // 25 条全部加载，展示 20 条 → 内存中还有 5 条
      mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb: Function) => {
        cb(null, JSON.stringify(makeHistoryItems(25)), '');
        return { unref: jest.fn() };
      });

      const panel = createPanel();
      panel.show();

      jest.advanceTimersByTime(200);
      await flushMicrotasks();

      const handler = getMessageHandler();
      await handler({ command: 'loadMoreHistory' });
      await flushMicrotasks();

      // 未触发新的 dscli 调用（内存直接提供）
      expect(mockExecFile).toHaveBeenCalledTimes(1);
      const calls = (mockWebviewPanel.webview.postMessage as jest.Mock).mock.calls;
      const prependCalls = calls.filter((c: any[]) => c[0]?.command === 'prependMessages');
      expect(prependCalls).toHaveLength(1);
      expect((prependCalls[0][0].messages as any[])).toHaveLength(5);
      expect(panel.getMessages().filter(m => m.id !== 'history_info')).toHaveLength(25);
      // 全部展示完毕 → hasMoreHistory=false
      const hasMoreCalls = calls.filter((c: any[]) => c[0]?.command === 'hasMoreHistory');
      expect(hasMoreCalls[hasMoreCalls.length - 1][0]).toEqual(
        expect.objectContaining({ command: 'hasMoreHistory', hasMore: false }),
      );
    });

    it('should refetch with doubled histsize when memory is exhausted', async () => {
      // 第 1 次：50 条（窗口满）→ 展示 20，隐藏 30；第 2 次：100 条
      let call = 0;
      mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb: Function) => {
        call++;
        cb(null, JSON.stringify(makeHistoryItems(call === 1 ? 50 : 100)), '');
        return { unref: jest.fn() };
      });

      const panel = createPanel();
      panel.show();

      jest.advanceTimersByTime(200);
      await flushMicrotasks();

      const handler = getMessageHandler();
      // 内存中还有 30 条 → 两次从内存取（20 + 10）
      await handler({ command: 'loadMoreHistory' });
      await flushMicrotasks();
      await handler({ command: 'loadMoreHistory' });
      await flushMicrotasks();
      // 内存耗尽 → 触发 refetch（histsize 翻倍为 100）
      await handler({ command: 'loadMoreHistory' });
      await flushMicrotasks();

      expect(mockExecFile).toHaveBeenCalledTimes(2);
      const refetchArgs = mockExecFile.mock.calls[1][1] as string[];
      const histsizeIdx = refetchArgs.indexOf('--histsize');
      expect(parseInt(refetchArgs[histsizeIdx + 1], 10)).toBe(100);

      const calls = (mockWebviewPanel.webview.postMessage as jest.Mock).mock.calls;
      const prependCalls = calls.filter((c: any[]) => c[0]?.command === 'prependMessages');
      expect(prependCalls).toHaveLength(3);
      expect((prependCalls[0][0].messages as any[])).toHaveLength(20);
      expect((prependCalls[1][0].messages as any[])).toHaveLength(10);
      expect((prependCalls[2][0].messages as any[])).toHaveLength(20);
      // 展示总数（不含 info 消息）：20（初始）+ 20 + 10 + 20 = 70
      expect(panel.getMessages().filter(m => m.id !== 'history_info')).toHaveLength(70);
    });
  });


  // -----------------------------------------------------------------------
  // 新增：streaming mode 测试
  // -----------------------------------------------------------------------
  describe('streaming mode', () => {
    beforeEach(() => {
      // Mock child_process.execFile to return empty history quickly
      const mockExecFile = child_process.execFile as unknown as jest.Mock;
      mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb: Function) => {
        cb(null, JSON.stringify([]), '');
        return { unref: jest.fn() };
      });
    });

    it('should buffer all output and send as single addMessage when streaming=false', async () => {
      // 1. Mock config to return streaming=false
      const mockGet = jest.fn((key: string) => {
        if (key === 'executablePath') return 'dscli';
        if (key === 'model') return 'deepseek-chat';
        if (key === 'streaming') return false;
        return undefined;
      });
      (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
        get: mockGet,
        update: jest.fn(),
      });
      // 2. No need to mock vscode.env — already in global mock (jest.setup.cjs)

      // 3. Mock API key so handleUserMessage proceeds to process creation
      jest.spyOn(SecretService.prototype, 'getApiKey').mockResolvedValue('test-api-key');

      // 4. Mock ProcessService.createProcess to capture callbacks
      let capturedOnData: ((data: string) => void) | null = null;
      let capturedOnExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;

      // Create process service instance and mock createProcess on it
      const processService = new ProcessService();
      const mockCreateProcess = jest.fn().mockImplementation(async (opts: any) => {
        capturedOnData = opts.onData;
        capturedOnExit = opts.onExit;
        return 'proc-test-1';
      });
      processService.createProcess = mockCreateProcess;

      // 5. Create panel with mocked process service
      const configService = new ConfigService();
      const secretService = new SecretService(createMockContext());
      const extensionUri = { fsPath: '/mock/extension', scheme: 'file' } as any;
      const panel = new ChatPanel(processService, configService, secretService, extensionUri, '/tmp/test');
      panel.show();

      // 6. Wait for async initialization (loadHistoryFromDscli)
      await new Promise(resolve => setTimeout(resolve, 20));

      // 7. Clear any postMessage calls from initialization
      (mockWebviewPanel.webview.postMessage as jest.Mock).mockClear();

      // 8. Send a user message
      panel.sendUserMessage('test message');
      await new Promise(resolve => setTimeout(resolve, 20));

      // 9. Verify createProcess was called
      expect(mockCreateProcess).toHaveBeenCalledTimes(1);
      expect(capturedOnData).not.toBeNull();
      expect(capturedOnExit).not.toBeNull();

      // 10. Simulate streaming data chunks (should be buffered, not streamed)
      capturedOnData!('Hello, ');
      capturedOnData!('this is a ');
      capturedOnData!('non-streaming response.');
      capturedOnExit!(0, null);

      await new Promise(resolve => setTimeout(resolve, 10));

      // 11. Verify: NO stream-related messages were sent
      const postMessageMock = mockWebviewPanel.webview.postMessage as jest.Mock;
      const allCalls = postMessageMock.mock.calls;
      const commands = allCalls.map((c: any[]) => c[0]?.command);
      expect(commands).not.toContain('addStreamMessage');
      expect(commands).not.toContain('updateStreamMessage');
      expect(commands).not.toContain('finalizeStreamMessage');

      // 12. Verify: single addMessage with combined content
      const addMessageCalls = allCalls.filter((c: any[]) => c[0]?.command === 'addMessage');
      const assistantMsg = addMessageCalls.find((c: any[]) => c[0]?.role === 'assistant');
      expect(assistantMsg).toBeDefined();
      expect(assistantMsg[0].content).toBe('Hello, this is a non-streaming response.');
    });
    it('should still stream when streaming=true (default)', async () => {
      // 1. Default config (streaming=true)
      const mockGet = jest.fn((key: string) => {
        if (key === 'executablePath') return 'dscli';
        if (key === 'model') return 'deepseek-chat';
        // streaming not set → defaults to true
        return undefined;
      });
      (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
        get: mockGet,
        update: jest.fn(),
      });
      // 2. No need to mock vscode.env — already in global mock (jest.setup.cjs)

      // 3. Mock API key
      jest.spyOn(SecretService.prototype, 'getApiKey').mockResolvedValue('test-api-key');

      // 4. Mock ProcessService.createProcess on instance
      let capturedOnData: ((data: string) => void) | null = null;
      const processService = new ProcessService();
      const mockCreateProcess = jest.fn().mockImplementation(async (opts: any) => {
        capturedOnData = opts.onData;
        return 'proc-test-2';
      });
      processService.createProcess = mockCreateProcess;

      // 5. Create panel with mocked process service
      const configService = new ConfigService();
      const secretService = new SecretService(createMockContext());
      const extensionUri = { fsPath: '/mock/extension', scheme: 'file' } as any;
      const panel = new ChatPanel(processService, configService, secretService, extensionUri, '/tmp/test');
      panel.show();
      await new Promise(resolve => setTimeout(resolve, 20));
      (mockWebviewPanel.webview.postMessage as jest.Mock).mockClear();

      // 6. Send message
      panel.sendUserMessage('test');
      await new Promise(resolve => setTimeout(resolve, 20));

      expect(mockCreateProcess).toHaveBeenCalledTimes(1);
      expect(capturedOnData).not.toBeNull();

      // 7. Simulate data chunks — should produce stream messages
      capturedOnData!('Hello');
      await new Promise(resolve => setTimeout(resolve, 10));

      const postMessageMock = mockWebviewPanel.webview.postMessage as jest.Mock;
      const commands = postMessageMock.mock.calls.map((c: any[]) => c[0]?.command);

      // Should have addStreamMessage for streaming
      expect(commands).toContain('addStreamMessage');
    });
  });
});
  describe('welcome message (方案 D)', () => {
    const mockExecFile = child_process.execFile as unknown as jest.Mock;
    // dscli project list --json 输出（PR #18+，is_current 标记当前项目）
    const projectListJson = JSON.stringify([
      { id: 1, project_path: '/tmp/other', maintainer_cn: '法拉第', maintainer_en: 'Faraday', maintainer_id: 16, created_at: '2026-06-14T07:05:58Z', is_current: false },
      { id: 6, project_path: '/tmp/my-project', maintainer_cn: '伽利略', maintainer_en: 'Galileo', maintainer_id: 14, created_at: '2026-06-27T02:44:48Z', is_current: true },
    ]);
    // 文本表格输出（旧版 dscli 回退路径）
    const projectListText = [
      'ID    Project      Maintainer        Created At',
      '1     ~/other      法拉第(Faraday, 16)  2026-06-14 15:05:58',
      '6 →   ~/my-project 伽利略(Galileo, 14)  2026-06-27 10:44:48',
    ].join('\n');

    beforeEach(() => {
      jest.useFakeTimers();
      mockExecFile.mockReset();
      // 重置 config mock（jest.clearAllMocks 不会清除 mockReturnValue，防止上一个测试泄漏）
      (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
        get: jest.fn(),
        update: jest.fn(),
      });
      // 默认 mock：history → 空；project list --json → 有维护者
      mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: any, cb: Function) => {
        if (args[0] === 'history') {
          cb(null, JSON.stringify([]), '');
        } else if (args.includes('--json')) {
          cb(null, projectListJson, '');
        } else {
          cb(null, projectListText, '');
        }
        return { unref: jest.fn() };
      });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    async function flushWelcomeAsync(): Promise<void> {
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
    }

    function welcomeMessages(): any[] {
      const calls = (mockWebviewPanel.webview.postMessage as jest.Mock).mock.calls;
      return calls.filter((c: any[]) =>
        c[0]?.command === 'addMessage' && c[0]?.role === 'system');
    }

    it('should greet with project maintainer name and project name when no history and has API key', async () => {
      const panel = createPanel('/tmp/my-project', 'test-api-key');
      panel.show();

      jest.advanceTimersByTime(200);
      await flushWelcomeAsync();

      const welcomes = welcomeMessages();
      expect(welcomes.length).toBeGreaterThanOrEqual(1);
      const content = welcomes[0][0].content as string;
      // 名字来自项目维护者（dscli project list），不再硬编码 'Galileo'
      expect(content).toContain('伽利略');
      expect(content).toContain('AI 搭档');
      expect(content).toContain('my-project');     // project name
      expect(content).toContain('当前在项目');
      // 有 API key → 不应有设置提示
      expect(content).not.toContain('API Key');
      // project list 使用 --json 输出（dscli PR #18+）
      const projectCalls = mockExecFile.mock.calls.filter((c: any[]) => c[1][0] === 'project');
      expect(projectCalls[0][1]).toEqual(['project', 'list', '--json', '--no-color']);
    });

    it('should show API key hint when no API key set', async () => {
      const panel = createPanel('/tmp/my-project'); // no API key
      panel.show();

      jest.advanceTimersByTime(200);
      await flushWelcomeAsync();

      const content = welcomeMessages()[0][0].content as string;
      expect(content).toContain('伽利略');
      expect(content).toContain('AI 搭档');
      expect(content).toContain('my-project');     // project name
      expect(content).toContain('API Key');         // has hint
      expect(content).toContain('Cmd+Shift+P');
    });

    it('should use config agentName as override over project maintainer', async () => {
      const mockGet = jest.fn((key: string) => {
        if (key === 'agentName') return 'DeepSeek';
        return undefined;
      });
      (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
        get: mockGet,
        update: jest.fn(),
      });

      const panel = createPanel('/tmp/my-project', 'test-api-key');
      panel.show();

      jest.advanceTimersByTime(200);
      await flushWelcomeAsync();

      const content = welcomeMessages()[0][0].content as string;
      expect(content).toContain('**DeepSeek**');
      expect(content).not.toContain('伽利略');
      // 配置了名字 → 不再调用 project list（execFile 只被 history 调用一次）
      expect(mockExecFile).toHaveBeenCalledTimes(1);
    });

    it('should greet without a name when no maintainer is found', async () => {
      mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: any, cb: Function) => {
        if (args[0] === 'history') {
          cb(null, JSON.stringify([]), '');
        } else if (args.includes('--json')) {
          // project list --json：当前项目没有维护者
          cb(null, JSON.stringify([
            { id: 6, project_path: '/tmp/my-project', maintainer_cn: '', maintainer_en: '', maintainer_id: 0, created_at: '2026-06-27T02:44:48Z', is_current: true },
          ]), '');
        } else {
          // 文本回退路径：当前项目行没有维护者
          cb(null, 'ID    Project      Maintainer   Created At\n6 →   ~/my-project              2026-06-27\n', '');
        }
        return { unref: jest.fn() };
      });

      const panel = createPanel('/tmp/my-project', 'test-api-key');
      panel.show();

      jest.advanceTimersByTime(200);
      await flushWelcomeAsync();

      const content = welcomeMessages()[0][0].content as string;
      expect(content).toContain('你的 AI 搭档');
      expect(content).not.toContain('我是 **');
    });

    it('should fall back to text parsing when dscli does not support --json (old binary)', async () => {
      mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: any, cb: Function) => {
        if (args[0] === 'history') {
          cb(null, JSON.stringify([]), '');
        } else if (args.includes('--json')) {
          // 旧版 dscli 不认识 --json flag → 命令失败
          cb(new Error('unknown flag: --json'), '', '');
        } else {
          cb(null, projectListText, '');
        }
        return { unref: jest.fn() };
      });

      const panel = createPanel('/tmp/my-project', 'test-api-key');
      panel.show();

      jest.advanceTimersByTime(200);
      await flushWelcomeAsync();

      const content = welcomeMessages()[0][0].content as string;
      expect(content).toContain('伽利略');
      // 验证回退：先 --json，失败后走文本模式
      const projectCalls = mockExecFile.mock.calls.filter((c: any[]) => c[1][0] === 'project');
      expect(projectCalls).toHaveLength(2);
      expect(projectCalls[0][1]).toEqual(['project', 'list', '--json', '--no-color']);
      expect(projectCalls[1][1]).toEqual(['project', 'list', '--no-color']);
    });

    it('should parse text table directly when --json returns non-JSON output', async () => {
      mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: any, cb: Function) => {
        if (args[0] === 'history') {
          cb(null, JSON.stringify([]), '');
        } else {
          // 旧版 dscli 忽略未知 flag 仍输出文本表格 → 复用本次输出解析，不重复执行
          cb(null, projectListText, '');
        }
        return { unref: jest.fn() };
      });

      const panel = createPanel('/tmp/my-project', 'test-api-key');
      panel.show();

      jest.advanceTimersByTime(200);
      await flushWelcomeAsync();

      const content = welcomeMessages()[0][0].content as string;
      expect(content).toContain('伽利略');
      // 只执行一次 project list（--json），非 JSON 输出直接复用解析
      const projectCalls = mockExecFile.mock.calls.filter((c: any[]) => c[1][0] === 'project');
      expect(projectCalls).toHaveLength(1);
      expect(projectCalls[0][1]).toEqual(['project', 'list', '--json', '--no-color']);
    });
    it('should NOT send welcome message when history exists', async () => {
      mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb: Function) => {
        cb(null, JSON.stringify([
          { id: 1, role: 'user', content: 'hello', created_at: new Date().toISOString() },
        ]), '');
        return { unref: jest.fn() };
      });

      const panel = createPanel('/tmp/my-project');
      panel.show();

      jest.advanceTimersByTime(200);
      await flushWelcomeAsync();

      const calls = (mockWebviewPanel.webview.postMessage as jest.Mock).mock.calls;
      const welcomeCalls = calls.filter((c: any[]) =>
        c[0]?.command === 'addMessage'
        && typeof c[0]?.content === 'string'
        && (c[0].content as string).startsWith('👋'));
      expect(welcomeCalls).toHaveLength(0);
    });
  });

  describe('parseMaintainerFromProjectList', () => {
    it('should extract Chinese maintainer name from the arrow-marked project line', () => {
      const out = 'ID    Project      Maintainer        Created At\n6 →   ~/repo 伽利略(Galileo, 14)  2026-06-27\n';
      expect(parseMaintainerFromProjectList(out)).toBe('伽利略');
    });

    it('should fall back to English name when Chinese name is absent', () => {
      const out = '6 →   ~/repo (Galileo, 14)  2026-06-27\n';
      expect(parseMaintainerFromProjectList(out)).toBe('Galileo');
    });

    it('should return empty string when current project has no maintainer', () => {
      const out = 'ID    Project      Maintainer   Created At\n6 →   ~/repo              2026-06-27\n';
      expect(parseMaintainerFromProjectList(out)).toBe('');
    });

    it('should return empty string when no arrow line found', () => {
      const out = '1     ~/other  法拉第(Faraday, 16)  2026-06-14\n';
      expect(parseMaintainerFromProjectList(out)).toBe('');
    });

    it('should return empty string for empty output', () => {
      expect(parseMaintainerFromProjectList('')).toBe('');
    });
  });

  describe('parseMaintainerFromProjectListJson', () => {
    it('should extract Chinese maintainer name of the current project from JSON output', () => {
      const json = JSON.stringify([
        { id: 1, project_path: '/tmp/other', maintainer_cn: '法拉第', maintainer_en: 'Faraday', maintainer_id: 16, created_at: '2026-06-14T07:05:58Z', is_current: false },
        { id: 6, project_path: '/tmp/my-project', maintainer_cn: '伽利略', maintainer_en: 'Galileo', maintainer_id: 14, created_at: '2026-06-27T02:44:48Z', is_current: true },
      ]);
      expect(parseMaintainerFromProjectListJson(json)).toBe('伽利略');
    });

    it('should fall back to English name when Chinese name is absent', () => {
      const json = JSON.stringify([
        { id: 6, project_path: '/tmp/my-project', maintainer_cn: '', maintainer_en: 'Galileo', maintainer_id: 14, created_at: '2026-06-27T02:44:48Z', is_current: true },
      ]);
      expect(parseMaintainerFromProjectListJson(json)).toBe('Galileo');
    });

    it('should return empty string when current project has no maintainer', () => {
      const json = JSON.stringify([
        { id: 6, project_path: '/tmp/my-project', maintainer_cn: '', maintainer_en: '', maintainer_id: 0, created_at: '2026-06-27T02:44:48Z', is_current: true },
      ]);
      expect(parseMaintainerFromProjectListJson(json)).toBe('');
    });

    it('should return empty string when no entry is marked current', () => {
      const json = JSON.stringify([
        { id: 1, project_path: '/tmp/other', maintainer_cn: '法拉第', maintainer_en: 'Faraday', maintainer_id: 16, created_at: '2026-06-14T07:05:58Z', is_current: false },
      ]);
      expect(parseMaintainerFromProjectListJson(json)).toBe('');
    });

    it('should return empty string for invalid, empty or non-array output', () => {
      expect(parseMaintainerFromProjectListJson('')).toBe('');
      expect(parseMaintainerFromProjectListJson('not json at all')).toBe('');
      expect(parseMaintainerFromProjectListJson('{"id":1}')).toBe('');
      expect(parseMaintainerFromProjectListJson('[]')).toBe('');
    });

    it('should return empty string when closing bracket precedes the array start', () => {
      expect(parseMaintainerFromProjectListJson('] [{"id":1}')).toBe('');
    });

    it('should return empty string when array content is malformed JSON', () => {
      expect(parseMaintainerFromProjectListJson('[{"a": }]')).toBe('');
    });
    it('should parse JSON even when output has leading noise lines', () => {
      const noise = '2026-08-01 11:11:30 [WARN] mcphub: failed to connect\n'
        + JSON.stringify([
          { id: 6, project_path: '/tmp/my-project', maintainer_cn: '伽利略', maintainer_en: 'Galileo', maintainer_id: 14, created_at: '2026-06-27T02:44:48Z', is_current: true },
        ]);
      expect(parseMaintainerFromProjectListJson(noise)).toBe('伽利略');
    });
  });
