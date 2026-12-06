// ==============================================
// Copyright (c) 2025 reall3d.com, MIT license
// ==============================================
/**
 * 浏览器端真实 WebGL 验证运行器（Node >= 24，本机需安装 Chrome/Edge）。
 *
 * 做法：启动 vite dev server，用 headless Chrome 打开测试页面，
 * 页面内以真实 three.js WebGLRenderer + DataTexture 驱动上传/回调，
 * 通过 CDP 抓取 console 与页面标题中的 RESULT 标记，断言全部通过后进程退出码为 0。
 *
 * 运行：
 *   node --experimental-strip-types tests/browser/run-browser-test.ts
 * 可通过环境变量指定浏览器：BROWSER_BIN="C:/path/to/chrome.exe"
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

const candidates = [
    process.env.BROWSER_BIN,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);
const browserBin = candidates.find(p => fs.existsSync(p));
if (!browserBin) {
    console.error('未找到 Chrome/Edge，可设置 BROWSER_BIN 环境变量指定浏览器路径');
    process.exit(2);
}

const PORT = 4317;
const TEST_PATH = process.env.TEST_PAGE || '/tests/browser/sh-palette.browser.test.html';
const TEST_URL = `http://localhost:${PORT}${TEST_PATH}`;
const userDataDir = path.join(repoRoot, 'node_modules', `.tmp-chrome-profile-${process.pid}`);

function waitForServer(port: number, timeoutMs = 90000) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        const tick = () => {
            const req = http.get({ port, path: '/', host: 'localhost' }, res => {
                res.resume();
                resolve();
            });
            req.on('error', () => {
                if (Date.now() > deadline) reject(new Error('vite dev server 启动超时'));
                else setTimeout(tick, 300);
            });
        };
        tick();
    });
}

async function main() {
    const vite = spawn(
        process.execPath,
        [path.join(repoRoot, 'node_modules/vite/bin/vite.js'), '--port', String(PORT), '--strictPort', '--host', 'localhost'],
        { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    vite.stdout.on('data', d => process.stdout.write(`[vite] ${d}`));
    vite.stderr.on('data', d => process.stderr.write(`[vite] ${d}`));

    let chrome;
    let exitCode = 1;
    try {
        await waitForServer(PORT);

        chrome = spawn(
            browserBin,
            [
                '--headless=new',
                '--disable-gpu-sandbox',
                '--no-sandbox',
                '--no-first-run',
                '--no-default-browser-check',
                '--disable-extensions',
                '--use-angle=swiftshader',
                '--enable-unsafe-swiftshader',
                '--enable-logging=stderr',
                '--v=0',
                `--user-data-dir=${userDataDir}`,
                '--dump-dom',
                '--virtual-time-budget=20000',
                TEST_URL,
            ],
            { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] },
        );

        let stdout = '';
        let stderr = '';
        chrome.stdout.on('data', d => (stdout += d.toString()));
        chrome.stderr.on('data', d => (stderr += d.toString()));

        const [code] = await once(chrome, 'exit');
        const consoleLines = stderr
            .split(/\r?\n/)
            .filter(l => /CONSOLE|INFO:CONSOLE/.test(l))
            .map(l => l.replace(/^.*CONSOLE(\(\d+\))?:\s*/, '').trim())
            .filter(Boolean);

        // --dump-dom 输出最终 DOM，测试结果写在 #log 文本里
        const domMatch = stdout.match(/<div id="log">([\s\S]*?)<\/div>/);
        const domText = domMatch ? domMatch[1].replace(/<br\s*\/?>/g, '\n') : `(未取到 #log DOM) 原始输出片段: ${stdout.slice(0, 1200)}`;
        console.log('\n===== 浏览器测试输出 =====');
        console.log(domText);
        if (consoleLines.length) {
            console.log('----- console -----');
            console.log(consoleLines.join('\n'));
        }

        const pass = code === 0 && /RESULT:PASS/.test(stdout) && /failures=0/.test(domText) && !/FAIL/.test(domText);
        console.log(`\n浏览器进程退出码=${code}，浏览器: ${path.basename(browserBin)}`);
        console.log(pass ? 'BROWSER TEST: PASS' : 'BROWSER TEST: FAIL');
        exitCode = pass ? 0 : 1;
    } catch (err) {
        console.error('运行浏览器测试失败:', err);
        exitCode = 1;
    } finally {
        if (chrome && !chrome.killed) {
            try {
                chrome.kill();
            } catch {}
        }
        vite.kill();
        // 仅清理本次启动的浏览器 profile 临时目录
        try {
            fs.rmSync(userDataDir, { recursive: true, force: true });
        } catch {}
    }
    process.exit(exitCode);
}

main();
