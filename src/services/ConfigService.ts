import * as vscode from 'vscode';
import { logger } from '../utils/logger';

export interface Config {
    executablePath: string;
    model: string;
    agentName: string;
    streaming: boolean;
}

export class ConfigService {
    // 不缓存配置 —— 每次 getConfig() 实时从 VS Code 设置读取，
    // 确保用户修改设置后立即生效，无需 Reload Window。
    // vscode.workspace.getConfiguration() 是轻量调用，性能开销可忽略。

    async initialize(): Promise<void> {
        logger.info('ConfigService 初始化');
    }

    private loadConfig(): Config {
        const config = vscode.workspace.getConfiguration('dscli');
        return {
            executablePath: config.get<string>('executablePath') || 'dscli',
            model: config.get<string>('model') || 'deepseek-v4-flash',
            agentName: config.get<string>('agentName') || 'Galileo',
            streaming: config.get<boolean>('streaming') ?? true,
        };
    }

    getConfig(): Config {
        return { ...this.loadConfig() };
    }

    async dispose(): Promise<void> {
        logger.info('ConfigService 清理');
    }
}
