# 球谐调色板（SH Palette）上传链路验证

调色板上传与启用的可靠链路由
`src/reall3d/meshs/splatmesh/ShPaletteTextureManager.ts` 状态机保证，
在 `SetupSplatMesh.ts` 中通过事件 `SplatUpdateShPalettesTexture` /
`SplatUpdateShPalettesReady` 接入。

## 一、纯逻辑单元测试（无需浏览器 / WebGL）

用假纹理模拟 three.js 渲染器的 `onUpdate`（GPU 上传完成）回调。

```bash
npm run test:palette
# 等价于
node --experimental-strip-types --test tests/sh-palette.manager.test.ts
```

要求 Node >= 22.6（开发机为 Node 24，已验证）。共 9 个用例。

## 二、真实 WebGL 端到端测试（headless Chrome + SwiftShader）

用真实 `three` 的 `DataTexture` 与 `WebGLRenderer` 驱动纹理上传，
验证生产环境下 `onUpdate` 回调、uniform 绑定与 `dispose` 行为。

```bash
npm run test:palette:browser
# 等价于
node --experimental-strip-types tests/browser/run-browser-test.ts
```

运行器会自动启动 vite dev server，再调用本机 Chrome/Edge 打开
`tests/browser/sh-palette.browser.test.html`，全部断言通过时进程退出码为 0。
如需指定浏览器，设置环境变量 `BROWSER_BIN` 指向可执行文件路径。

## 四种关键状态下 shPalettesReady 与当前纹理的取值

| 情况 | shPalettesReady | 当前纹理 (`manager.texture` / uniform `shPalettes`) |
| --- | --- | --- |
| 上传前（初始/复位） | `false`，着色器走逐点球谐分支 | 1×1 中性灰占位 `DataTexture`（RGBA8UI），保证 `usampler2D` 始终绑定有效纹理 |
| 上传中（已调 upload，GPU 回调未触发） | `false`，继续逐点着色，不会黑屏 | 新的 960×1024 调色板纹理（`needsUpdate=true`，等待 GPU 上传），旧纹理已 `dispose` |
| 上传完成（`onUpdate` 回调触发且为最后一次） | `true`，切到调色板分支 | 960×1024 调色板纹理 |
| 连续覆盖（多次 upload） | 上传期间恒为 `false`，仅最后一次上传完成后变 `true` | 始终指向最后一次 upload 的纹理；前几次纹理立即 `dispose`，其迟到回调被代次令牌丢弃 |
| 空数据（`null`/`undefined`/长度 0）或创建失败 | `false`，保持/回到逐点模式，绝不无着色 | 回到 1×1 占位纹理，上一份调色板纹理被 `dispose`，无残留 |

## 清理路径

- 小场景渲染收尾（`OnSmallSceneShowDone`）：`clearImageData()` 清空当前纹理
  CPU 端 `image.data`（GPU 资源保留）并把 ready 复位为 `false`，重新添加模型时回到逐点模式。
- 材质销毁（`SplatMaterialDispose`）：`dispose()` 释放调色板 GPU 纹理、
  清空 uniform 并把 ready 复位为 `false`，之后所有迟到回调均被忽略。
