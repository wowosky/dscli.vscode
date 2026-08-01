/**
 * ConfigService 单元测试
 *
 * 测试配置读取逻辑：默认值、自定义值、不可变返回、配置变更实时生效。
 * streaming 配置开关测试。
 *
 * 关键行为：ConfigService 不缓存配置，每次 getConfig() 都实时从 VS Code 设置读取，
 * 因此用户修改设置后立即生效，无需 Reload Window。
 */
import * as vscode from 'vscode';
import { ConfigService } from '../services/ConfigService';

describe('ConfigService', () => {
  const mockGet = jest.fn();

  beforeEach(() => {
    (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
      get: mockGet,
      update: jest.fn(),
    });
  });

  describe('getConfig', () => {
    it('should return default values when no config is set', () => {
      mockGet.mockReturnValue(undefined);

      const service = new ConfigService();
      const config = service.getConfig();

      expect(config.executablePath).toBe('dscli');
      expect(config.model).toBe('deepseek-v4-flash');
      // agentName 不再硬编码默认值（如 'Galileo'）— 留空表示未配置，
      // 由 ChatPanel 从项目分配表解析维护者名
      expect(config.agentName).toBe('');
      expect(config.streaming).toBe(true);
    });


    it('should return user-configured values', () => {
      mockGet.mockImplementation((key: string) => {
        if (key === 'executablePath') return '/usr/local/bin/dscli';
        if (key === 'model') return 'deepseek-reasoner';
        if (key === 'agentName') return 'DeepSeek';
        if (key === 'streaming') return false;
        return undefined;
      });

      const service = new ConfigService();
      const config = service.getConfig();

      expect(config.executablePath).toBe('/usr/local/bin/dscli');
      expect(config.model).toBe('deepseek-reasoner');
      expect(config.agentName).toBe('DeepSeek');
      expect(config.streaming).toBe(false);
    });

    it('should treat explicit empty agentName as not configured', () => {
      mockGet.mockImplementation((key: string) => {
        if (key === 'agentName') return '';
        return undefined;
      });

      const service = new ConfigService();
      expect(service.getConfig().agentName).toBe('');
    });

    it('should return a defensive copy (mutations do not affect subsequent calls)', () => {
      mockGet.mockReturnValue(undefined);

      const service = new ConfigService();
      const config1 = service.getConfig();
      config1.executablePath = 'MUTATED';
      config1.streaming = false;

      const config2 = service.getConfig();
      expect(config2.executablePath).toBe('dscli');
      expect(config2.streaming).toBe(true);
    });

    it('should reflect config changes immediately on next getConfig()', () => {
      // 第一次调用：返回默认值
      mockGet.mockReturnValue(undefined);

      const service = new ConfigService();

      const config1 = service.getConfig();
      expect(config1.streaming).toBe(true);

      // 模拟用户在 VS Code 设置中修改了 dscli.streaming
      mockGet.mockImplementation((key: string) => {
        if (key === 'streaming') return false;
        return undefined;
      });

      // 第二次调用：应该反映最新的设置值，无需重新创建 ConfigService 或 Reload Window
      const config2 = service.getConfig();
      expect(config2.streaming).toBe(false);
    });
  });

  describe('initialize', () => {
    it('should resolve without error', async () => {
      mockGet.mockReturnValue(undefined);
      const service = new ConfigService();
      await expect(service.initialize()).resolves.toBeUndefined();
    });
  });
});
