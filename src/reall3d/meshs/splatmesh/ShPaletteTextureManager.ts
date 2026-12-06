// ==============================================
// Copyright (c) 2025 reall3d.com, MIT license
// ==============================================

/**
 * 可释放的纹理最小结构（与 three.js 的 DataTexture 结构兼容）
 */
export interface DisposableTexture {
    needsUpdate: boolean;
    internalFormat: string | null;
    onUpdate: (() => void) | null;
    image: { data: any };
    dispose(): void;
}

export interface ShPaletteTextureManagerOptions {
    /** 调色板纹理宽度（列方向，固定 960，与着色器 invW 对齐） */
    width: number;
    /** 调色板纹理高度（行方向，固定 1024，与着色器 invH 对齐） */
    height: number;
    /** 创建 RGBA8UI 整数纹理（生产环境注入 three.js 的 DataTexture 构造） */
    createTexture: (data: Uint8Array<ArrayBuffer>, width: number, height: number) => DisposableTexture;
    /** 就绪标志变化回调（true：切到调色板分支；false：回到逐点球谐分支） */
    onReadyChange: (ready: boolean) => void;
    /** 需要重绘时回调（一般转发 NotifyViewerNeedUpdate） */
    onNeedUpdate: () => void;
}

/**
 * 球谐调色板纹理上传状态机
 *
 * 可靠链路保证：
 * 1. 上传期间 ready 保持 false，着色器继续使用逐点球谐数据；
 * 2. 只有纹理真正上传完成（onUpdate 回调）且该次上传仍是最后一次时，才置 ready=true；
 * 3. 上传失败 / 数据为空 / 复位时一律保持（或回到）逐点模式，画面不会进入无着色状态；
 * 4. 连续多次上传以最后一次为准（version 代次令牌），旧上传结果不得覆盖新数据；
 * 5. 被替换的旧纹理立即 dispose，避免显存泄漏。
 */
export class ShPaletteTextureManager {
    private readonly width: number;
    private readonly height: number;
    private readonly createTexture: (data: Uint8Array<ArrayBuffer>, width: number, height: number) => DisposableTexture;
    private readonly onReadyChange: (ready: boolean) => void;
    private readonly onNeedUpdate: () => void;

    /** 当前绑定到 uniform 的纹理（始终非空，初始/复位时为 1x1 占位纹理） */
    private currentTexture: DisposableTexture;
    /** 上传代次令牌：每次发起新上传 +1，过期回调据此丢弃 */
    private version = 0;
    /** 就绪标志：只有最后一次上传完成后才为 true */
    private ready = false;
    /** 整体销毁标记，销毁后忽略一切回调 */
    private disposed = false;

    constructor(options: ShPaletteTextureManagerOptions) {
        this.width = options.width;
        this.height = options.height;
        this.createTexture = options.createTexture;
        this.onReadyChange = options.onReadyChange;
        this.onNeedUpdate = options.onNeedUpdate;
        this.currentTexture = this.createFallbackTexture();
    }

    /** 当前纹理（供 uniform 读取） */
    public get texture(): DisposableTexture {
        return this.currentTexture;
    }

    /** 当前是否处于调色板着色模式 */
    public get isReady(): boolean {
        return this.ready;
    }

    /** 当前上传代次（测试/诊断用） */
    public get currentVersion(): number {
        return this.version;
    }

    /**
     * 创建逐点模式占位纹理（1x1，中性灰 128）。
     * ready=false 时着色器根本不会采样它，仅保证 usampler2D 始终绑定有效纹理。
     */
    private createFallbackTexture(): DisposableTexture {
        const data = new Uint8Array(4);
        data.fill(128);
        const texture = this.createTexture(data, 1, 1);
        texture.internalFormat = 'RGBA8UI';
        texture.needsUpdate = true;
        return texture;
    }

    private setReady(ready: boolean): void {
        if (this.disposed || this.ready === ready) return;
        this.ready = ready;
        this.onReadyChange(ready);
    }

    /**
     * 上传一份新的调色板数据。
     *
     * 时序：先回到逐点模式 → 绑定新纹理并发起 GPU 上传 → 上传完成回调里再切调色板模式。
     * 空数据或上传异常时保持逐点模式，不会让画面进入无着色状态。
     *
     * @param ui8s 调色板字节数据（RGBA8UI，宽度固定 width）
     * @returns 本次上传的代次令牌；空数据/销毁后调用返回 0
     */
    public upload(ui8s: Uint8Array | null | undefined): number {
        if (this.disposed) return 0;

        // 空数据：复位到逐点模式，保留上一份调色板也不允许（避免切换模型后残留）
        if (!ui8s || !ui8s.length) {
            this.resetToPointMode();
            return 0;
        }

        // 1. 发起新一轮上传，立即回到逐点模式，上传期间着色器继续用逐点球谐数据
        const version = ++this.version;
        this.setReady(false);

        let newTexture: DisposableTexture;
        try {
            // 2. 组装纹理数据：未覆盖区域填充中性灰（128 映射到 SH 系数 0）
            const data = new Uint8Array(this.width * this.height * 4);
            data.fill(128);
            data.set(ui8s);

            newTexture = this.createTexture(data, this.width, this.height);
            newTexture.internalFormat = 'RGBA8UI';
        } catch (err) {
            // 纹理创建失败：保持逐点模式，状态不前进
            console.error('ShPaletteTextureManager: create palette texture failed', err);
            this.onNeedUpdate();
            return 0;
        }

        const previousTexture = this.currentTexture;
        const manager = this;
        newTexture.onUpdate = () => {
            // 3. 只有最后一次上传（代次匹配且纹理仍是当前对象）的完成回调才能启用调色板。
            //    使用闭包捕获的纹理引用而非 this，避免外部包装 onUpdate 时丢失接收者。
            if (manager.disposed || version !== manager.version || newTexture !== manager.currentTexture) return;
            manager.setReady(true);
            manager.onNeedUpdate();
        };

        // 4. 绑定新纹理并发起 GPU 上传（needsUpdate 由渲染器在下一帧消费，完成后触发 onUpdate）
        this.currentTexture = newTexture;
        newTexture.needsUpdate = true;
        this.onNeedUpdate();

        // 5. 释放被替换的旧纹理，避免显存泄漏
        if (previousTexture && previousTexture !== newTexture) {
            previousTexture.onUpdate = null;
            previousTexture.dispose();
        }

        return version;
    }

    /**
     * 复位到逐点球谐模式：重新绑定 1x1 占位纹理、ready 置 false。
     * 已在上传中的旧纹理回调会因代次/身份不匹配被丢弃。
     */
    public resetToPointMode(): void {
        if (this.disposed) return;

        // 使所有在途上传的完成回调失效
        this.version++;
        this.setReady(false);

        const previousTexture = this.currentTexture;
        const fallback = this.createFallbackTexture();
        this.currentTexture = fallback;
        this.onNeedUpdate();

        if (previousTexture && previousTexture !== fallback) {
            previousTexture.onUpdate = null;
            previousTexture.dispose();
        }
    }

    /**
     * 小场景渲染收尾：清空当前纹理的 CPU 端数据（GPU 资源保留），并复位就绪标志，
     * 保证之后重新添加模型时回到逐点模式。
     */
    public clearImageData(): void {
        if (this.disposed) return;
        this.version++;
        this.setReady(false);
        this.currentTexture.image.data = null;
        this.onNeedUpdate();
    }

    /**
     * 材质销毁：释放全部 GPU 纹理资源并复位状态。
     */
    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.version++;
        this.ready = false;
        if (this.currentTexture) {
            this.currentTexture.onUpdate = null;
            this.currentTexture.dispose();
        }
        this.currentTexture = null;
    }
}
