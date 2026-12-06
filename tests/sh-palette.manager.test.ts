// ==============================================
// Copyright (c) 2025 reall3d.com, MIT license
// ==============================================
/**
 * 球谐调色板上传链路验证（无需浏览器 / WebGL，使用假纹理模拟 GPU 上传回调）。
 *
 * 本地运行（Node >= 22.6，推荐 24）：
 *   node --experimental-strip-types --test tests/sh-palette.manager.test.ts
 *
 * 覆盖场景：
 *   1. 上传前：shPalettesReady=false，纹理为 1x1 占位纹理（逐点模式）
 *   2. 上传后（onUpdate 回调触发）：ready=true，纹理切换为 960x1024 调色板纹理
 *   3. 连续覆盖：以最后一次为准，先发起的旧上传回调不得再置 ready / 覆盖新纹理
 *   4. 空数据：ready 保持/回到 false，纹理回到占位纹理（逐点模式，不残留旧调色板）
 *   另含：纹理创建失败、小场景收尾 clearImageData、材质销毁 dispose 三条保护路径。
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ShPaletteTextureManager, type DisposableTexture } from '../src/reall3d/meshs/splatmesh/ShPaletteTextureManager.ts';

/** 假纹理：记录 dispose 次数，手动触发 onUpdate 模拟 three.js 渲染器完成 GPU 上传 */
class FakeTexture implements DisposableTexture {
    public needsUpdate = false;
    public internalFormat: string | null = null;
    public onUpdate: (() => void) | null = null;
    public image: { data: any };
    public disposed = false;
    public readonly data: Uint8Array;
    public readonly width: number;
    public readonly height: number;

    constructor(data: Uint8Array, width: number, height: number) {
        this.data = data;
        this.width = width;
        this.height = height;
        this.image = { data };
    }

    dispose(): void {
        this.disposed = true;
        this.onUpdate = null;
    }

    /** 模拟渲染器在纹理真正上传到 GPU 后触发的回调 */
    simulateGpuUploadDone(): void {
        this.onUpdate?.call(this);
    }
}

interface ManagerHarness {
    manager: ShPaletteTextureManager;
    readyValues: boolean[];
    needUpdateCount: number;
    textures: FakeTexture[];
}

function createHarness(createShouldFail = false): ManagerHarness {
    const readyValues: boolean[] = [];
    const textures: FakeTexture[] = [];
    const harness: ManagerHarness = { manager: null as any, readyValues, needUpdateCount: 0, textures };
    harness.manager = new ShPaletteTextureManager({
        width: 960,
        height: 1024,
        createTexture: (data, width, height) => {
            // 仅让 960x1024 的调色板纹理创建失败（模拟大纹理 GPU 分配失败），1x1 占位纹理照常创建
            if (createShouldFail && width !== 1) throw new Error('mock create texture failure');
            const tex = new FakeTexture(data, width, height);
            textures.push(tex);
            return tex;
        },
        onReadyChange: ready => readyValues.push(ready),
        onNeedUpdate: () => harness.needUpdateCount++,
    });
    return harness;
}

const PALETTE_WIDTH = 960;
const PALETTE_HEIGHT = 1024;

function makePalette(seed: number, length = 60): Uint8Array {
    const ui8s = new Uint8Array(length);
    for (let i = 0; i < length; i++) ui8s[i] = (seed + i) & 0xff;
    return ui8s;
}

beforeEach(() => {});

test('场景1 上传前：ready=false，绑定 1x1 占位纹理，着色器走逐点球谐分支', () => {
    const { manager, readyValues } = createHarness();

    assert.equal(manager.isReady, false, '初始 shPalettesReady 必须为 false');
    const fallback = manager.texture as FakeTexture;
    assert.equal(fallback.width, 1, '初始纹理为 1x1 占位纹理');
    assert.equal(fallback.height, 1);
    assert.equal(fallback.internalFormat, 'RGBA8UI');
    assert.deepEqual(Array.from(fallback.data), [128, 128, 128, 128], '占位数据为中性灰 128');
    assert.equal(readyValues.length, 0, '构造期间不应产生 ready 变更事件');
});

test('场景2 上传期间保持逐点模式；仅 onUpdate 回调后 ready=true 且切换为调色板纹理', () => {
    const harness = createHarness();
    const { manager, readyValues } = harness;
    const fallback = manager.texture as FakeTexture;

    const version = manager.upload(makePalette(7));
    assert.ok(version > 0);

    // 上传已发起但 GPU 回调尚未触发：必须仍处于逐点模式
    assert.equal(manager.isReady, false, '上传完成前 shPalettesReady 必须保持 false');
    const paletteTex = manager.texture as FakeTexture;
    assert.notEqual(paletteTex, fallback, 'uniform 已指向新纹理对象');
    assert.equal(paletteTex.width, PALETTE_WIDTH);
    assert.equal(paletteTex.height, PALETTE_HEIGHT);
    assert.equal(paletteTex.internalFormat, 'RGBA8UI', '新纹理必须显式设置 RGBA8UI');
    assert.equal(paletteTex.needsUpdate, true, 'needsUpdate=true 请求 GPU 上传');
    assert.equal(paletteTex.data.length, PALETTE_WIDTH * PALETTE_HEIGHT * 4);
    assert.equal(paletteTex.data[0], 7, '调色板数据已拷贝到纹理缓冲区头部');
    assert.equal(fallback.disposed, true, '被替换的旧占位纹理必须 dispose，避免显存泄漏');
    assert.equal(harness.needUpdateCount >= 1, true, '上传发起时通知重绘');

    // 模拟渲染器完成 GPU 上传
    paletteTex.simulateGpuUploadDone();
    assert.equal(manager.isReady, true, '上传完成回调后 shPalettesReady 才置 true');
    assert.deepEqual(readyValues, [true], 'ready 仅在回调后由 false->true 变化一次');
    assert.equal(manager.texture, paletteTex, '当前纹理即调色板纹理');
});

test('场景3 连续覆盖：最后一次上传为准，旧上传完成回调不得置 ready 或覆盖新纹理', () => {
    const { manager } = createHarness();

    // 第一次上传（不触发其 GPU 回调）
    const v1 = manager.upload(makePalette(1));
    const tex1 = manager.texture as FakeTexture;
    assert.equal(manager.isReady, false);

    // 第二次上传立即覆盖
    const v2 = manager.upload(makePalette(2));
    const tex2 = manager.texture as FakeTexture;
    assert.notEqual(tex1, tex2);
    assert.ok(v2 > v1, '代次令牌单调递增');
    assert.equal(tex1.disposed, true, '第一次上传的纹理被第二次替换时立即释放');
    assert.equal(manager.isReady, false, '覆盖发生后仍保持逐点模式，直到最后一次上传完成');

    // 旧上传的 GPU 回调迟到：必须被丢弃
    tex1.simulateGpuUploadDone();
    assert.equal(manager.isReady, false, '过期上传的回调不得把 ready 置真');
    assert.equal(manager.texture, tex2, '过期回调不得改变当前纹理');

    // 第三次上传再覆盖，然后第二次回调迟到，同样丢弃
    const v3 = manager.upload(makePalette(3));
    const tex3 = manager.texture as FakeTexture;
    assert.ok(v3 > v2);
    assert.equal(tex2.disposed, true);
    tex2.simulateGpuUploadDone();
    assert.equal(manager.isReady, false);
    assert.equal(manager.texture, tex3);

    // 最后一次上传完成 -> 启用调色板
    tex3.simulateGpuUploadDone();
    assert.equal(manager.isReady, true, '只有最后一次上传的回调能启用调色板');
    assert.equal(manager.texture, tex3);
    assert.equal((tex3.data as Uint8Array)[0], 3, '当前纹理承载最后一次的数据');
});

test('场景3b 已就绪后再次上传：先回到逐点模式，新上传完成后再启用（无黑屏窗口）', () => {
    const { manager, readyValues } = createHarness();

    const t1 = manager.texture as FakeTexture;
    manager.upload(makePalette(11));
    const tex1 = manager.texture as FakeTexture;
    tex1.simulateGpuUploadDone();
    assert.equal(manager.isReady, true);

    manager.upload(makePalette(22));
    const tex2 = manager.texture as FakeTexture;
    assert.equal(manager.isReady, false, '新一轮上传开始即回到逐点模式，着色器不会采样未就绪纹理');
    assert.equal(tex1.disposed, true);

    tex2.simulateGpuUploadDone();
    assert.equal(manager.isReady, true);
    assert.deepEqual(readyValues, [true, false, true], 'ready 序列：true -> false -> true');
    assert.equal(manager.texture, tex2);
});

test('场景4 空数据（null/undefined/空数组）：保持逐点模式并复位，不残留上一份调色板', () => {
    const { manager } = createHarness();

    // 先让一份调色板就绪
    manager.upload(makePalette(9));
    const paletteTex = manager.texture as FakeTexture;
    paletteTex.simulateGpuUploadDone();
    assert.equal(manager.isReady, true);

    for (const empty of [null, undefined, new Uint8Array(0)]) {
        manager.upload(empty as any);
        assert.equal(manager.isReady, false, '空数据后 shPalettesReady 必须为 false');
        const cur = manager.texture as FakeTexture;
        assert.equal(cur.width, 1, '空数据后回到 1x1 占位纹理');
        assert.equal(cur.height, 1);
        assert.equal(paletteTex.disposed, true, '上一份调色板纹理必须被释放，杜绝残留与显存泄漏');
    }

    // 初始即空数据：状态不变、仍为逐点模式
    const fresh = createHarness();
    const before = fresh.manager.texture;
    fresh.manager.upload(null);
    assert.equal(fresh.manager.isReady, false);
    assert.notEqual(fresh.manager.texture, before, '即使初次为空也会复位纹理（占位纹理被安全替换）');
    assert.equal((fresh.manager.texture as FakeTexture).width, 1);
});

test('保护路径1 纹理创建失败/抛异常：ready 保持 false，画面停留逐点模式', () => {
    const originalError = console.error;
    console.error = () => {}; // 该用例故意触发创建失败，抑制预期错误日志
    try {
        const failing = createHarness(true);
        const fallback = failing.manager.texture as FakeTexture;

        const token = failing.manager.upload(makePalette(5));
        assert.equal(token, 0, '失败时返回令牌 0');
        assert.equal(failing.manager.isReady, false, '创建失败不得启用调色板');
        assert.equal(failing.manager.texture, fallback, '失败时保留原占位纹理，uniform 仍有效');
        assert.equal(fallback.disposed, false, '占位纹理不得被误销毁');
    } finally {
        console.error = originalError;
    }
});

test('保护路径2 小场景收尾 clearImageData：清 CPU 数据、ready=false，重新添加模型回到逐点模式', () => {
    const { manager } = createHarness();
    manager.upload(makePalette(4));
    const tex = manager.texture as FakeTexture;
    tex.simulateGpuUploadDone();
    assert.equal(manager.isReady, true);

    manager.clearImageData();
    assert.equal(manager.isReady, false, '收尾后 ready 复位为 false');
    assert.equal(tex.image.data, null, '纹理 CPU 数据被清空（GPU 资源保留）');
    assert.equal(tex.disposed, false, 'clearImageData 不销毁 GPU 纹理');

    // 收尾后若旧上传回调迟到，也必须被丢弃
    tex.simulateGpuUploadDone();
    assert.equal(manager.isReady, false, '收尾使在途回调失效');

    // 模拟重新添加模型：新上传可正常就绪
    manager.upload(makePalette(8));
    const tex2 = manager.texture as FakeTexture;
    assert.equal(tex2.width, PALETTE_WIDTH);
    assert.equal(tex.disposed, true, '重新上传时旧纹理被释放');
    tex2.simulateGpuUploadDone();
    assert.equal(manager.isReady, true);
});

test('保护路径3 材质销毁 dispose：释放纹理、复位标志，之后忽略一切回调', () => {
    const { manager } = createHarness();
    manager.upload(makePalette(6));
    const tex = manager.texture as FakeTexture;

    manager.dispose();
    assert.equal(tex.disposed, true, '调色板纹理被销毁');
    assert.equal(manager.isReady, false, '销毁后 ready 为 false');

    // 销毁后回调与再次调用均为安全空操作
    tex.simulateGpuUploadDone();
    assert.equal(manager.upload(makePalette(1)), 0, '销毁后上传返回 0 且不抛异常');
    assert.doesNotThrow(() => manager.resetToPointMode());
    assert.doesNotThrow(() => manager.clearImageData());
    assert.doesNotThrow(() => manager.dispose(), '重复 dispose 幂等');
});

test('resetToPointMode：显式复位到逐点模式并释放当前调色板纹理', () => {
    const { manager } = createHarness();
    manager.upload(makePalette(2));
    const tex = manager.texture as FakeTexture;
    tex.simulateGpuUploadDone();
    assert.equal(manager.isReady, true);

    manager.resetToPointMode();
    assert.equal(manager.isReady, false);
    assert.equal(tex.disposed, true);
    const fallback = manager.texture as FakeTexture;
    assert.equal(fallback.width, 1);
    assert.equal(fallback.height, 1);

    // 复位后旧回调失效
    tex.simulateGpuUploadDone();
    assert.equal(manager.isReady, false);
});
