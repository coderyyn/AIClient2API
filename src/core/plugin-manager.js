/**
 * 插件管理器 - 可插拔插件系统核心
 * 
 * 功能：
 * 1. 插件注册与加载
 * 2. 生命周期管理（init/destroy）
 * 3. 扩展点管理（中间件、路由、钩子）
 * 4. 插件配置管理
 */

import { atomicWriteFile } from '../utils/file-lock.js';
import { projectionError } from '../runtime/projection-error.js';
import { requireSynchronousProjectionResult } from '../runtime/projection-write-store.js';
import { promises as fs } from 'fs';
import logger from '../utils/logger.js';
import { existsSync } from 'fs';
import path from 'path';
import { performance } from 'node:perf_hooks';
import requestContext from '../utils/context.js';
import { checkAuth } from '../ui-modules/auth.js';
import {
    auditSecurityEvent,
    isInsidePath,
    isSafePluginRequestPath,
    scanPluginDirectory,
    validatePluginExport,
    validatePluginId
} from './plugin-security.js';
import { RuntimeHookBridge } from '../runtime/runtime-hook-bridge.js';

// 插件配置文件路径
const PLUGINS_CONFIG_FILE = path.join(process.cwd(), 'configs', 'plugins.json');

// 插件目录
const BUILTIN_PLUGINS_DIR = path.join(process.cwd(), 'src', 'plugins');
const USER_PLUGINS_DIR = path.join(process.cwd(), 'src', 'plugins-user');

// 默认禁用的插件列表
const DEFAULT_DISABLED_PLUGINS = ['api-potluck', 'ai-monitor', 'model-usage-stats', 'ip-node-proxy'];
const PLUGIN_OPERATION_TIMEOUT_MS = 10000;
const PLUGIN_MAX_ERROR_COUNT = 3;

function routeMatches(route, method, requestPath) {
    if (route.method !== '*' && route.method.toUpperCase() !== method) return false;
    if (route.path instanceof RegExp) {
        route.path.lastIndex = 0;
        return route.path.test(requestPath);
    }
    return typeof route.path === 'string' && (requestPath === route.path || requestPath.startsWith(route.path + '/'));
}

function isPublicPluginRoute(plugin, route) {
    return route.public === true && !!plugin._baseDir && isInsidePath(BUILTIN_PLUGINS_DIR, plugin._baseDir);
}

async function requirePluginManagementAuth(req, res) {
    if (await checkAuth(req)) return true;
    res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: false, error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } }));
    return false;
}

function normalizePluginFailure(pluginName, reason) {
    const message = reason instanceof Error
        ? reason.message
        : `Non-Error plugin rejection (${reason === null ? 'null' : reason === undefined ? 'undefined' : typeof reason})`;

    return Object.assign(new Error(message || 'Unknown plugin failure'), {
        pluginName,
        cause: reason,
        reason
    });
}

/**
 * 插件类型常量
 */
export const PLUGIN_TYPE = {
    AUTH: 'auth',           // 认证插件，参与认证流程
    MIDDLEWARE: 'middleware' // 普通中间件，不参与认证
};

/**
 * 插件接口定义（JSDoc 类型）
 * @typedef {Object} Plugin
 * @property {string} name - 插件名称（唯一标识）
 * @property {string} version - 插件版本
 * @property {string} [description] - 插件描述
 * @property {string} [type] - 插件类型：'auth'（认证插件）或 'middleware'（普通中间件，默认）
 * @property {boolean} [enabled] - 是否启用（默认 true）
 * @property {number} [_priority] - 优先级，数字越小越先执行（默认 100）
 * @property {boolean} [_builtin] - 是否为内置插件（内置插件最后执行）
 * @property {Function} [init] - 初始化钩子 (config) => Promise<void>
 * @property {Function} [destroy] - 销毁钩子 () => Promise<void>
 * @property {Function} [middleware] - 请求中间件 (req, res, requestUrl, config) => Promise<{handled: boolean, data?: Object}>
 * @property {Function} [authenticate] - 认证方法（仅 type='auth' 时有效）(req, res, requestUrl, config) => Promise<{handled: boolean, authorized: boolean|null, error?: Object, data?: Object}>
 * @property {Array<{method: string, path: string|RegExp, handler: Function}>} [routes] - 路由定义
 * @property {string[]} [staticPaths] - 静态文件路径（相对于 static 目录）
 * @property {Object} [hooks] - 钩子函数
 * @property {Function} [hooks.onBeforeRequest] - 请求前钩子 (req, config) => Promise<void>
 * @property {Function} [hooks.onAfterResponse] - 响应后钩子 (req, res, config) => Promise<void>
 * @property {Function} [hooks.onContentGenerated] - 内容生成后钩子 (config) => Promise<void>
 */

/**
 * 插件管理器类
 */
class PluginManager {
    ownsUsageProjections() {
        return process.env.USAGE_PROJECTION_ENABLED === 'true'
            && ['control', 'standalone'].includes(this.runtimeRole);
    }

    requiredUsageProjectionError(name) {
        return Object.assign(new Error(`Required usage projection ${name} is unavailable`), {
            code: 'USAGE_PROJECTION_PLUGIN_REQUIRED', projectionName: name, phase: 'availability'
        });
    }

    constructor() {
        /** @type {Map<string, Plugin>} */
        this.plugins = new Map();
        /** @type {Object} */
        this.pluginsConfig = { plugins: {} };
        /** @type {boolean} */
        this.initialized = false;
        /** @type {Object} */
        this.config = null; // 存储服务器全局配置
        this.runtimeRole = process.env.RUNTIME_WORKER_ROLE || 'standalone';
        this.runtimeHookBridge = this.runtimeRole === 'execution' && process.send
            ? new RuntimeHookBridge({ send: message => process.send(message) })
            : null;
    }

    /**
     * 加载插件配置文件
     * 永远生成默认配置，如果本地文件存在则合并，但不覆盖 enabled 字段
     */
    async loadConfig() {
        try {
            // 1. 永远生成默认配置
            const defaultConfig = await this.generateDefaultConfig();
            
            // 2. 如果本地文件存在，读取并合并
            if (existsSync(PLUGINS_CONFIG_FILE)) {
                const content = await fs.readFile(PLUGINS_CONFIG_FILE, 'utf8');
                const localConfig = JSON.parse(content);
                
                // 3. 合并配置：遍历默认配置中的所有插件
                for (const [pluginName, defaultPluginConfig] of Object.entries(defaultConfig.plugins)) {
                    const localPluginConfig = localConfig.plugins?.[pluginName];
                    
                    if (localPluginConfig) {
                        // 本地配置存在，合并但保留本地的 enabled 字段
                        defaultConfig.plugins[pluginName] = {
                            ...defaultPluginConfig,
                            ...localPluginConfig,
                            enabled: localPluginConfig.enabled // 保留本地的 enabled 字段
                        };
                    }
                    // 如果本地配置不存在该插件，使用默认配置
                }
            }
            
            this.pluginsConfig = defaultConfig;
            await this.saveConfig();
        } catch (error) {
            logger.error('[PluginManager] Failed to load config:', error.message);
            this.pluginsConfig = { plugins: {} };
        }
    }

    /**
     * 扫描插件目录生成默认配置
     * @returns {Promise<Object>} 默认插件配置
     */
    async generateDefaultConfig() {
        const defaultConfig = { plugins: {} };
        const dirs = [BUILTIN_PLUGINS_DIR, USER_PLUGINS_DIR];
        
        for (const pluginsDir of dirs) {
            try {
                if (!existsSync(pluginsDir)) {
                    continue;
                }
                
                const entries = await fs.readdir(pluginsDir, { withFileTypes: true });
                
                for (const entry of entries) {
                    if (!entry.isDirectory()) continue;
                    try {
                        validatePluginId(entry.name, 'plugin directory name');
                    } catch (error) {
                        logger.warn(`[PluginManager] Skipping plugin directory "${entry.name}": ${error.message}`);
                        continue;
                    }
                    
                    const pluginPath = path.join(pluginsDir, entry.name, 'index.js');
                    if (!existsSync(pluginPath)) continue;
                    
                    try {
                        if (pluginsDir === USER_PLUGINS_DIR) {
                            const enabled = !DEFAULT_DISABLED_PLUGINS.includes(entry.name);
                            defaultConfig.plugins[entry.name] = {
                                enabled: enabled,
                                description: ''
                            };
                            logger.info(`[PluginManager] Found user plugin for default config: ${entry.name}`);
                            continue;
                        }

                        // 动态导入插件以获取其元信息
                        const pluginModule = await import(`file://${pluginPath}`);
                        const plugin = pluginModule.default || pluginModule;
                        
                        if (plugin && plugin.name) {
                            // 检查是否在默认禁用列表中
                            const enabled = !DEFAULT_DISABLED_PLUGINS.includes(plugin.name);
                            defaultConfig.plugins[plugin.name] = {
                                enabled: enabled,
                                description: plugin.description || ''
                            };
                            logger.info(`[PluginManager] Found plugin for default config: ${plugin.name} in ${pluginsDir}`);
                        }
                    } catch (importError) {
                        // 如果导入失败，使用目录名作为插件名
                        // 检查是否在默认禁用列表中
                        const enabled = !DEFAULT_DISABLED_PLUGINS.includes(entry.name);
                        defaultConfig.plugins[entry.name] = {
                            enabled: enabled,
                            description: ''
                        };
                        logger.warn(`[PluginManager] Could not import plugin ${entry.name}, using directory name:`, importError.message);
                    }
                }
            } catch (error) {
                logger.error(`[PluginManager] Failed to scan plugins directory ${pluginsDir}:`, error.message);
            }
        }
        
        return defaultConfig;
    }

    /**
     * 保存插件配置文件
     */
    async saveConfig() {
        if (this.runtimeRole === 'execution') return;
        try {
            const dir = path.dirname(PLUGINS_CONFIG_FILE);
            if (!existsSync(dir)) {
                await fs.mkdir(dir, { recursive: true });
            }
            await atomicWriteFile(PLUGINS_CONFIG_FILE, JSON.stringify(this.pluginsConfig, null, 2), { encoding: 'utf8', mode: 0o600 });
        } catch (error) {
            logger.error('[PluginManager] Failed to save config:', error.message);
        }
    }

    /**
     * 注册插件
     * @param {Plugin} plugin - 插件对象
     */
    register(plugin) {
        if (!plugin.name) {
            throw new Error('Plugin must have a name');
        }
        const isUserPlugin = plugin._baseDir && isInsidePath(USER_PLUGINS_DIR, plugin._baseDir);
        validatePluginExport(plugin, plugin.name, isUserPlugin);
        const existing = this.plugins.get(plugin.name);
        if (existing && existing._placeholder) {
            this.plugins.set(plugin.name, plugin);
            logger.info(`[PluginManager] Replaced placeholder plugin: ${plugin.name} v${plugin.version || '1.0.0'}`);
            return;
        }
        if (existing) {
            logger.warn(`[PluginManager] Plugin "${plugin.name}" is already registered, skipping`);
            return;
        }
        this.plugins.set(plugin.name, plugin);
        logger.info(`[PluginManager] Registered plugin: ${plugin.name} v${plugin.version || '1.0.0'}`);
    }

    registerPlaceholder(name, description = '', baseDir = null) {
        validatePluginId(name);
        if (this.plugins.has(name)) return;
        this.plugins.set(name, {
            name,
            version: '1.0.0',
            description,
            _enabled: false,
            _placeholder: true,
            _baseDir: baseDir
        });
        logger.info(`[PluginManager] Registered disabled plugin placeholder: ${name}`);
    }

    /**
     * 初始化所有已启用的插件
     * @param {Object} config - 服务器配置
     */
    async initAll(config) {
        this.config = config;
        await this.loadConfig();
        if (this.ownsUsageProjections()) {
            this.initialized = false;
            for (const name of ['api-potluck', 'model-usage-stats']) {
                const plugin = this.plugins.get(name);
                if (!plugin || plugin._placeholder || typeof plugin.init !== 'function'
                    || this.pluginsConfig.plugins[name]?.enabled === false) {
                    throw this.requiredUsageProjectionError(name);
                }
            }
        }
        
        for (const [name, plugin] of this.plugins) {
            const pluginConfig = this.pluginsConfig.plugins[name] || {};
            const enabled = pluginConfig.enabled !== false; // 默认启用
            const executionSkipped = this.runtimeRole === 'execution'
                && name === 'model-usage-stats';
            const executionLocalRawCapture = this.runtimeRole === 'execution' && name === 'request-audit';
            
            if (!enabled || executionSkipped) {
                logger.info(`[PluginManager] Plugin "${name}" is disabled, skipping init`);
                continue;
            }

            try {
                if (typeof plugin.init === 'function') {
                    const pluginInitConfig = executionLocalRawCapture
                        ? { ...config, _requestAuditExecutionLocalOnly: true }
                        : config;
                    await this.executePluginOperation(plugin, 'init', () => plugin.init(pluginInitConfig));
                    if (this.ownsUsageProjections() && ['api-potluck', 'model-usage-stats'].includes(name)
                        && !plugin.usageProjection) throw this.requiredUsageProjectionError(name);
                    logger.info(`[PluginManager] Initialized plugin: ${name}`);
                }
                plugin._enabled = true;
            } catch (error) {
                this.recordPluginError(plugin, 'init', error);
                plugin._enabled = false;
                if (this.ownsUsageProjections()
                    && ['api-potluck', 'model-usage-stats'].includes(name)) {
                    // Never accept and ACK metering events after a required
                    // projection failed to initialize its authoritative state.
                    throw error;
                }
            }
        }
        
        this.initialized = true;
    }

    /**
     * 销毁所有插件
     */
    async destroyAll({ operationTimeoutMs = PLUGIN_OPERATION_TIMEOUT_MS } = {}) {
        const failures = [];

        try {
            for (const [name, plugin] of this.plugins) {
                if (!plugin._enabled) continue;

                try {
                    if (typeof plugin.destroy === 'function') {
                        await this.executePluginOperation(plugin, 'destroy', () => plugin.destroy(), operationTimeoutMs);
                        logger.info(`[PluginManager] Destroyed plugin: ${name}`);
                    }
                } catch (reason) {
                    const failure = normalizePluginFailure(name, reason);
                    this.recordPluginError(plugin, 'destroy', failure);
                    failures.push(failure);
                }
            }
        } finally {
            this.initialized = false;
        }

        if (failures.length > 0) {
            throw new AggregateError(
                failures,
                `Failed to destroy plugins: ${failures.map(error => `${error.pluginName}: ${error.message}`).join('; ')}`
            );
        }
    }

    configureRuntimeHookBridge({ durableTransport } = {}) {
        if (!this.runtimeHookBridge && durableTransport) {
            this.runtimeHookBridge = new RuntimeHookBridge({ send: null, durableTransport });
            return this.runtimeHookBridge;
        }
        if (!this.runtimeHookBridge) return null;
        this.runtimeHookBridge.durableTransport = durableTransport || null;
        return this.runtimeHookBridge;
    }

    /**
     * 检查插件是否启用
     * @param {string} name - 插件名称
     * @returns {boolean}
     */
    isEnabled(name) {
        const plugin = this.plugins.get(name);
        return plugin && plugin._enabled === true;
    }

    /**
     * 获取所有启用的插件（按优先级排序）
     * 优先级数字越小越先执行，内置插件（_builtin: true）最后执行
     * @returns {Plugin[]}
     */
    getEnabledPlugins() {
        return Array.from(this.plugins.values())
            .filter(p => p._enabled)
            .sort((a, b) => {
                // 内置插件排在最后
                const aBuiltin = a._builtin ? 1 : 0;
                const bBuiltin = b._builtin ? 1 : 0;
                if (aBuiltin !== bBuiltin) return aBuiltin - bBuiltin;
                
                // 按优先级排序（数字越小越先执行）
                const aPriority = a._priority || 100;
                const bPriority = b._priority || 100;
                return aPriority - bPriority;
            });
    }

    /**
     * 获取所有认证插件（按优先级排序）
     * @returns {Plugin[]}
     */
    getAuthPlugins() {
        return this.getEnabledPlugins().filter(p =>
            p.type === PLUGIN_TYPE.AUTH && typeof p.authenticate === 'function'
        );
    }

    /**
     * 获取所有普通中间件插件（按优先级排序）
     * @returns {Plugin[]}
     */
    getMiddlewarePlugins() {
        return this.getEnabledPlugins().filter(p =>
            p.type !== PLUGIN_TYPE.AUTH && typeof p.middleware === 'function'
        );
    }

    /**
     * 执行认证流程
     * 只有 type='auth' 的插件会参与认证
     *
     * 认证插件返回值说明：
     * - { handled: true } - 请求已被处理（如发送了错误响应），停止后续处理
     * - { authorized: true, data: {...} } - 认证成功，可附带数据
     * - { authorized: false } - 认证失败，已发送错误响应
     * - { authorized: null } - 此插件不处理该请求，继续下一个认证插件
     *
     * @param {http.IncomingMessage} req - HTTP 请求
     * @param {http.ServerResponse} res - HTTP 响应
     * @param {URL} requestUrl - 解析后的 URL
     * @param {Object} config - 服务器配置
     * @returns {Promise<{handled: boolean, authorized: boolean}>}
     */
    async executeAuth(req, res, requestUrl, config) {
        const authPlugins = this.getAuthPlugins();
        
        for (const plugin of authPlugins) {
            try {
                const result = await this.executePluginOperation(plugin, 'authenticate', () => plugin.authenticate(req, res, requestUrl, config));
                
                if (!result) continue;
                
                // 如果请求已被处理（如发送了错误响应），停止执行
                if (result.handled) {
                    return { handled: true, authorized: false };
                }
                
                // 如果认证失败，停止执行
                if (result.authorized === false) {
                    return { handled: true, authorized: false };
                }
                
                // 如果认证成功，合并数据并返回
                if (result.authorized === true) {
                    if (result.data) {
                        Object.assign(config, result.data);
                    }
                    return { handled: false, authorized: true };
                }
                
                // authorized === null 表示此插件不处理，继续下一个
            } catch (error) {
                this.recordPluginError(plugin, 'authenticate', error);
            }
        }
        
        // 没有任何认证插件处理，返回未授权
        return { handled: false, authorized: false };
    }

    /**
     * 执行普通中间件
     * 只有 type!='auth' 的插件会执行
     *
     * 中间件返回值说明：
     * - { handled: true } - 请求已被处理，停止后续处理
     * - { handled: false, data: {...} } - 继续处理，可附带数据
     * - null/undefined - 继续执行下一个中间件
     *
     * @param {http.IncomingMessage} req - HTTP 请求
     * @param {http.ServerResponse} res - HTTP 响应
     * @param {URL} requestUrl - 解析后的 URL
     * @param {Object} config - 服务器配置
     * @returns {Promise<{handled: boolean}>}
     */
    async executeMiddleware(req, res, requestUrl, config) {
        const middlewarePlugins = this.getMiddlewarePlugins();
        
        for (const plugin of middlewarePlugins) {
            try {
                const result = await this.executePluginOperation(plugin, 'middleware', () => plugin.middleware(req, res, requestUrl, config));
                
                if (!result) continue;
                
                // 如果请求已被处理，停止执行
                if (result.handled) {
                    return { handled: true };
                }
                
                // 合并数据
                if (result.data) {
                    Object.assign(config, result.data);
                }
            } catch (error) {
                this.recordPluginError(plugin, 'middleware', error);
            }
        }
        
        return { handled: false };
    }

    /**
     * 执行所有插件的路由处理
     * @param {string} method - HTTP 方法
     * @param {string} path - 请求路径
     * @param {http.IncomingMessage} req - HTTP 请求
     * @param {http.ServerResponse} res - HTTP 响应
     * @param {Object} [config] - 当前请求配置
     * @returns {Promise<boolean>} - 是否已处理
     */
    isPublicRoute(method, path) {
        if (!isSafePluginRequestPath(path)) return false;
        return this.getEnabledPlugins().some(plugin => Array.isArray(plugin.routes) &&
            plugin.routes.some(route => routeMatches(route, method, path) && isPublicPluginRoute(plugin, route)));
    }

    async executeRoutes(method, path, req, res, config) {
        if (!isSafePluginRequestPath(req?.url || path) || !isSafePluginRequestPath(path)) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ success: false, error: { code: 'INVALID_PLUGIN_PATH' } }));
            return true;
        }
        for (const plugin of this.getEnabledPlugins()) {
            if (!Array.isArray(plugin.routes)) continue;
            
            for (const route of plugin.routes) {
                if (routeMatches(route, method, path)) {
                    if (!isPublicPluginRoute(plugin, route) && !await requirePluginManagementAuth(req, res)) return true;
                    try {
                        const handled = await this.executePluginOperation(
                            plugin,
                            `route:${route.path}`,
                            () => route.handler(method, path, req, res, config),
                            route.operationTimeoutMs
                        );
                        if (handled) return true;
                    } catch (error) {
                        this.recordPluginError(plugin, `route:${route.path}`, error);
                        if (error?.code === 'PLUGIN_OPERATION_TIMEOUT') {
                            if (!res.headersSent && !res.writableEnded) {
                                res.writeHead(504, { 'Content-Type': 'application/json; charset=utf-8' });
                                res.end(JSON.stringify({
                                    success: false,
                                    error: {
                                        message: '插件路由处理超时，请稍后重试',
                                        code: 'PLUGIN_ROUTE_TIMEOUT'
                                    }
                                }));
                            }
                            return true;
                        }
                    }
                }
            }
        }

        for (const plugin of this.plugins.values()) {
            if (plugin._enabled || !Array.isArray(plugin.routes)) continue;

            for (const route of plugin.routes) {
                if (routeMatches(route, method, path)) {
                    if (!await requirePluginManagementAuth(req, res)) return true;
                    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({
                        success: false,
                        error: {
                            message: `插件未启用：${plugin.name}`,
                            code: 'PLUGIN_DISABLED'
                        }
                    }));
                    return true;
                }
            }
        }

        return false;
    }

    /**
     * 获取所有插件的静态文件路径
     * @returns {string[]}
     */
    getStaticPaths() {
        const paths = [];
        for (const plugin of this.plugins.values()) {
            if (Array.isArray(plugin.staticPaths)) {
                paths.push(...plugin.staticPaths);
            }
        }
        return paths;
    }

    /**
     * 检查路径是否是插件静态文件
     * @param {string} path - 请求路径
     * @returns {boolean}
     */
    isPluginStaticPath(path) {
        const staticPaths = this.getStaticPaths();
        return staticPaths.some(sp => path === sp || path === '/' + sp);
    }

    /**
     * 获取静态路径所属插件
     * @param {string} path - 请求路径
     * @returns {Plugin|null}
     */
    getPluginByStaticPath(path) {
        for (const plugin of this.plugins.values()) {
            if (!Array.isArray(plugin.staticPaths)) continue;

            const matched = plugin.staticPaths.some(sp => path === sp || path === '/' + sp);
            if (matched) {
                return plugin;
            }
        }

        return null;
    }

    /**
     * 执行钩子函数
     * @param {string} hookName - 钩子名称
     * @param  {...any} args - 钩子参数
     */
    async executeHook(hookName, ...args) {
        const bridgedHooks = ['onUnaryResponse', 'onStreamChunk', 'onContentGenerated', 'onRequestCompleted', 'onUpstreamRequestPrepared'];
        if (this.runtimeHookBridge && bridgedHooks.includes(hookName)) {
            const startedAt = performance.now();
            try {
                await this.runtimeHookBridge.handle(hookName, args[0]);
            } finally {
                requestContext.get('runtimeRequest')?.recordStage?.(
                    `runtimeHookBridge:${hookName}`,
                    performance.now() - startedAt
                );
            }
        }
        for (const plugin of this.getEnabledPlugins()) {
            if (this.runtimeHookBridge && ['api-potluck', 'request-audit', 'model-usage-stats'].includes(plugin.name)) {
                const allowExecutionLocalRawCapture = plugin.name === 'request-audit' && hookName === 'onUpstreamRequestPrepared';
                if (!allowExecutionLocalRawCapture) continue;
            }
            if (!plugin.hooks || typeof plugin.hooks[hookName] !== 'function') continue;
            
            try {
                await this.executePluginOperation(plugin, `hook:${hookName}`, () => plugin.hooks[hookName](...args));
            } catch (error) {
                this.recordPluginError(plugin, `hook:${hookName}`, error);
            }
        }
    }

    async executeUsageProjection(pluginName, hookName, args = [], eventId = null) {
        const plugin = this.plugins.get(pluginName);
        if (this.ownsUsageProjections() && ['api-potluck', 'model-usage-stats'].includes(pluginName)
            && (!plugin || plugin._enabled !== true || !plugin.usageProjection)) throw this.requiredUsageProjectionError(pluginName);
        if (!plugin || plugin._enabled !== true) return false;
        const hook = plugin.hooks?.[hookName];
        if (typeof hook !== 'function') return false;
        const projectionArgs = [...args];
        if (projectionArgs[0] && typeof projectionArgs[0] === 'object' && !Array.isArray(projectionArgs[0])) {
            projectionArgs[0] = { ...projectionArgs[0], _runtimeEventId: eventId };
        }
        return this.executePluginOperation(
            plugin,
            `usage-projection:${hookName}`,
            () => hook(...projectionArgs)
        );
    }

    async executeUsageProjectionBatch(pluginName, items = [], { signal } = {}) {
        const plugin = this.plugins.get(pluginName);
        if (this.ownsUsageProjections() && ['api-potluck', 'model-usage-stats'].includes(pluginName)
            && (!plugin || plugin._enabled !== true || !plugin.usageProjection)) {
            const error = this.requiredUsageProjectionError(pluginName);
            return { completed: [], failed: items.map(item => ({ ...item, error: error.message })),
                error, retryable: false, requiresRestart: true };
        }
        if (!plugin || plugin._enabled !== true) {
            return { completed: items, failed: [] };
        }
        if (plugin.usageProjection) {
            const protocol = plugin.usageProjection;
            let phase = 'prepare';
            let prepared;
            let prepareReturned = false;
            let result;
            try {
                signal?.throwIfAborted();
                prepared = await protocol.prepare?.(items, { signal });
                prepareReturned = true;
                signal?.throwIfAborted();
                phase = 'transaction';
                if (protocol.store.runProjectionWrite?.constructor?.name === 'AsyncFunction') {
                    throw new TypeError('Projection store runner must be synchronous');
                }
                const draft = requireSynchronousProjectionResult(protocol.store.runProjectionWrite({
                    buildDraft: protocol.buildDraft.bind(protocol, items, prepared),
                    applySql: protocol.applySql.bind(protocol),
                    publish: protocol.publish.bind(protocol)
                }), 'Projection store runner must be synchronous');
                phase = 'finalize';
                // Once committed, finish finalization and its ledger ACK even
                // when shutdown cancels pre-transaction preparation.
                await protocol.finalize?.(draft, prepared);
                result = { completed: items, failed: [] };
            } catch (caught) {
                const error = projectionError(caught, { projectionName: pluginName });
                error.phase ||= phase;
                // prepare/finalize failures are not replayable without a durable
                // plugin-specific idempotency contract. Default to fail-closed.
                const cancelled = phase === 'prepare' && signal?.aborted && caught === signal.reason;
                const retryable = cancelled || (phase === 'transaction' && error.safeToRetry === true);
                result = {
                    completed: [], failed: items.map(item => ({ ...item, error: error.message })),
                    error, retryable, requiresRestart: !retryable,
                    attemptDurationMs: error.attemptDurationMs || 0
                };
            } finally {
                // prepare owns cleanup until it returns, including a return of
                // undefined. Afterwards exactly one finish owns the lease.
                if (prepareReturned && protocol.finish) {
                    try {
                        if (protocol.finish.constructor?.name === 'AsyncFunction') {
                            throw new TypeError('Projection finish must be synchronous');
                        }
                        requireSynchronousProjectionResult(protocol.finish(prepared), 'Projection finish must be synchronous');
                    } catch (caught) {
                        const cleanup = projectionError(caught, { projectionName: pluginName, phase: 'finish' });
                        const error = result?.error || cleanup;
                        if (error !== cleanup) error.cleanupError = cleanup;
                        error.safeToRetry = false;
                        error.requiresRestart = true;
                        result = {
                            completed: [], failed: items.map(item => ({ ...item, error: error.message })),
                            error, retryable: false, requiresRestart: true,
                            attemptDurationMs: error.attemptDurationMs || 0
                        };
                    }
                }
            }
            return result;
        }
        const completed = [];
        const failed = [];
        try {
            await plugin.beginUsageProjectionBatch?.();
            for (const item of items) {
                try {
                    await this.executeUsageProjection(pluginName, item.hookName, item.args, item.eventId);
                    completed.push(item);
                } catch (error) {
                    failed.push({ ...item, error: error?.message || String(error) });
                }
            }
            await plugin.commitUsageProjectionBatch?.();
            return { completed, failed };
        } catch (error) {
            try { await plugin.rollbackUsageProjectionBatch?.(); }
            catch (rollbackError) { error.rollbackError = rollbackError; }
            return {
                completed: [],
                failed: items.map(item => ({ ...item, error: error?.message || String(error) })),
                requiresRestart: true,
                error: projectionError(error, { projectionName: pluginName, phase: error.phase || 'legacy-batch' })
            };
        }
    }

    executePluginOperation(plugin, operationName, fn, operationTimeoutMs = PLUGIN_OPERATION_TIMEOUT_MS) {
        const startedAt = performance.now();
        const runtimeRequest = requestContext.get('runtimeRequest');
        const recordDuration = () => runtimeRequest?.recordStage?.(
            `plugin:${plugin?.name || 'unknown'}:${operationName}`,
            performance.now() - startedAt
        );
        const operationPromise = Promise.resolve().then(fn);
        if (operationTimeoutMs === null) {
            return operationPromise.then(result => {
                recordDuration();
                plugin._errorCount = 0;
                return result;
            }, error => {
                recordDuration();
                throw error;
            });
        }

        const timeoutMs = Number.isFinite(Number(operationTimeoutMs))
            ? Math.max(0, Number(operationTimeoutMs))
            : PLUGIN_OPERATION_TIMEOUT_MS;
        let timeoutId;
        const timeoutPromise = new Promise((_, reject) => {
            timeoutId = setTimeout(() => {
                const error = new Error(`Plugin operation timed out after ${timeoutMs}ms`);
                error.code = 'PLUGIN_OPERATION_TIMEOUT';
                reject(error);
            }, timeoutMs);
            if (timeoutId.unref) timeoutId.unref();
        });

        return Promise.race([
            operationPromise,
            timeoutPromise
        ]).then(result => {
            recordDuration();
            plugin._errorCount = 0;
            return result;
        }, error => {
            recordDuration();
            throw error;
        }).finally(() => clearTimeout(timeoutId));
    }

    recordPluginError(plugin, operationName, error) {
        plugin._errorCount = (plugin._errorCount || 0) + 1;
        logger.error(`[PluginManager] ${operationName} error in plugin "${plugin.name}":`, error.message);
        auditSecurityEvent({
            type: 'plugin_error',
            plugin: plugin.name,
            operation: operationName,
            error: error.message,
            errorCount: plugin._errorCount
        });

        if (plugin._errorCount >= PLUGIN_MAX_ERROR_COUNT) {
            plugin._enabled = false;
            logger.error(`[PluginManager] Plugin "${plugin.name}" disabled after ${plugin._errorCount} consecutive errors`);
            auditSecurityEvent({
                type: 'plugin_disabled',
                plugin: plugin.name,
                reason: 'max_error_count',
                errorCount: plugin._errorCount
            });
        }
    }

    /**
     * 获取插件列表（用于 API）
     * @returns {Object[]}
     */
    getPluginList() {
        const list = [];
        for (const [name, plugin] of this.plugins) {
            const pluginConfig = this.pluginsConfig.plugins[name] || {};
            const isUserPlugin = !!(plugin._baseDir && isInsidePath(USER_PLUGINS_DIR, plugin._baseDir));
            list.push({
                name: plugin.name,
                version: plugin.version || '1.0.0',
                description: plugin.description || pluginConfig.description || '',
                enabled: plugin._enabled === true,
                hasMiddleware: typeof plugin.middleware === 'function',
                hasRoutes: Array.isArray(plugin.routes) && plugin.routes.length > 0,
                hasHooks: plugin.hooks && Object.keys(plugin.hooks).length > 0,
                isBuiltin: !isUserPlugin
            });
        }
        return list;
    }

    /**
     * 启用/禁用插件
     * @param {string} name - 插件名称
     * @param {boolean} enabled - 是否启用
     */
    async setPluginEnabled(name, enabled) {
        validatePluginId(name);
        if (!this.pluginsConfig.plugins[name]) {
            this.pluginsConfig.plugins[name] = {};
        }
        this.pluginsConfig.plugins[name].enabled = enabled;
        await this.saveConfig();
        
        const plugin = this.plugins.get(name);
        if (!plugin) {
            if (enabled) {
                await this.loadAndInitPlugin(name);
            }
            return;
        }

        if (enabled) {
            if (plugin._placeholder) {
                await this.loadAndInitPlugin(name);
                return;
            }
            if (!plugin._enabled && typeof plugin.init === 'function') {
                await this.executePluginOperation(plugin, 'init', () => plugin.init(this.config));
            }
            plugin._enabled = true;
            plugin._errorCount = 0;
        } else {
            if (plugin._enabled && typeof plugin.destroy === 'function') {
                await this.executePluginOperation(plugin, 'destroy', () => plugin.destroy());
            }
            plugin._enabled = false;
        }
    }

    /**
     * 卸载插件
     * @param {string} name - 插件名称
     */
    async uninstallPlugin(name) {
        validatePluginId(name);
        
        // 只能卸载用户插件
        const pluginDir = path.join(USER_PLUGINS_DIR, name);
        
        if (!isInsidePath(USER_PLUGINS_DIR, pluginDir)) {
            throw new Error('不合法的插件名称');
        }
        
        if (!existsSync(pluginDir)) {
            throw new Error('插件不存在或为内置插件，无法卸载');
        }
        
        const plugin = this.plugins.get(name);
        if (plugin) {
            if (plugin._enabled && typeof plugin.destroy === 'function') {
                try {
                    await this.executePluginOperation(plugin, 'destroy', () => plugin.destroy());
                } catch (error) {
                    logger.error(`[PluginManager] Failed to destroy plugin ${name} during uninstall:`, error.message);
                }
            }
            this.plugins.delete(name);
        }
        
        // 从配置中移除
        if (this.pluginsConfig.plugins[name]) {
            delete this.pluginsConfig.plugins[name];
            await this.saveConfig();
        }
        
        // 删除文件目录
        await fs.rm(pluginDir, { recursive: true, force: true });
        logger.info(`[PluginManager] Uninstalled plugin: ${name}`);
    }

    /**
     * 加载并初始化单个插件（用于热插拔）
     * @param {string} name - 插件目录名
     */
    async loadAndInitPlugin(name) {
        validatePluginId(name);
        let pluginPath = path.join(USER_PLUGINS_DIR, name, 'index.js');
        let isUserPlugin = true;
        if (!existsSync(pluginPath)) {
            pluginPath = path.join(BUILTIN_PLUGINS_DIR, name, 'index.js');
            isUserPlugin = false;
        }
        
        if (!existsSync(pluginPath)) {
            throw new Error(`Plugin entry not found for "${name}" in user, builtin or legacy directories`);
        }

        try {
            if (isUserPlugin) {
                await scanPluginDirectory(path.dirname(pluginPath), name);
            }
            // 动态导入，使用时间戳避免 ESM 缓存
            const pluginModule = await import(`file://${pluginPath}?t=${Date.now()}`);
            const plugin = pluginModule.default || pluginModule;
            
            if (plugin && plugin.name) {
                plugin._baseDir = path.dirname(pluginPath);
                validatePluginExport(plugin, name, isUserPlugin);
                this.register(plugin);
                
                // 重新加载配置以确保包含新插件
                await this.loadConfig();
                
                const pluginConfig = this.pluginsConfig.plugins[plugin.name] || this.pluginsConfig.plugins[name] || {};
                const enabled = pluginConfig.enabled !== false;
                
                if (enabled) {
                    if (typeof plugin.init === 'function') {
                        await this.executePluginOperation(plugin, 'init', () => plugin.init(this.config));
                    }
                    plugin._enabled = true;
                    plugin._errorCount = 0;
                    logger.info(`[PluginManager] Plugin ${plugin.name} loaded and initialized dynamically`);
                }
                
                return plugin;
            }
        } catch (error) {
            logger.error(`[PluginManager] Failed to load and init plugin ${name}:`, error.message);
            throw error;
        }
    }
}

// 单例实例
const pluginManager = new PluginManager();

/**
 * 自动发现并加载插件
 * 扫描内置和用户插件目录
 */
export async function discoverPlugins() {
    const dirs = [BUILTIN_PLUGINS_DIR, USER_PLUGINS_DIR];
    await pluginManager.loadConfig();
    
    for (const pluginsDir of dirs) {
        try {
            if (!existsSync(pluginsDir)) {
                if (pluginsDir === USER_PLUGINS_DIR) {
                    await fs.mkdir(pluginsDir, { recursive: true });
                    logger.info(`[PluginManager] Created user plugins directory: ${pluginsDir}`);
                }
                continue;
            }
            
            const entries = await fs.readdir(pluginsDir, { withFileTypes: true });
            
            for (const entry of entries) {
                if (!entry.isDirectory()) continue;
                
                const pluginPath = path.join(pluginsDir, entry.name, 'index.js');
                if (!existsSync(pluginPath)) continue;
                try {
                    validatePluginId(entry.name, 'plugin directory name');
                } catch (error) {
                    logger.warn(`[PluginManager] Skipping plugin directory "${entry.name}": ${error.message}`);
                    continue;
                }

                const pluginConfig = pluginManager.pluginsConfig.plugins[entry.name] || {};
                if (pluginsDir === USER_PLUGINS_DIR && pluginConfig.enabled === false) {
                    pluginManager.registerPlaceholder(entry.name, pluginConfig.description || '', path.dirname(pluginPath));
                    logger.info(`[PluginManager] User plugin "${entry.name}" is disabled, skipping import`);
                    continue;
                }
                
                try {
                    if (pluginsDir === USER_PLUGINS_DIR) {
                        await scanPluginDirectory(path.dirname(pluginPath), entry.name);
                    }
                    // 动态导入插件
                    const pluginModule = await import(`file://${pluginPath}`);
                    const plugin = pluginModule.default || pluginModule;
                    
                    if (plugin && plugin.name) {
                        plugin._baseDir = path.dirname(pluginPath);
                        validatePluginExport(plugin, entry.name, pluginsDir === USER_PLUGINS_DIR);
                        pluginManager.register(plugin);
                    }
                } catch (error) {
                    logger.error(`[PluginManager] Failed to load plugin from ${entry.name} in ${pluginsDir}:`, error.message);
                }
            }
        } catch (error) {
            logger.error(`[PluginManager] Failed to discover plugins in ${pluginsDir}:`, error.message);
        }
    }
}

/**
 * 获取插件管理器实例
 * @returns {PluginManager}
 */
export function getPluginManager() {
    return pluginManager;
}

// 导出类和实例
export { PluginManager, pluginManager };
