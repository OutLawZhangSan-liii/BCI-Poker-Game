# 神工-神游 V2.0 Windows 版本说明

## 软件撰写信息

| 项目 | 当前交付版本 |
| --- | --- |
| 产品名称 | 神工-神游 |
| Windows 程序名称 | 神工-神游 |
| 当前版本 | V2.0（程序版本 2.0.0） |
| 主程序 | ShengongShenyou.exe |
| 平台 | Windows 10/11，64 位 x64 |
| 前端 | React、TypeScript、Vite；Electron 37.10.3 |
| 网关 | 内置 Python 3.12.14、NumPy 与 SciPy；PyInstaller 6.16.0 打包 |
| 安装形式 | NSIS 离线安装包，当前用户安装，桌面与开始菜单快捷方式 |
| 功能 | 游戏牌桌、公路驾驶、教学模式与顶栏设备操作；真实 EEG 接入、刺激呈现、信号观察、FBCCA 选牌及本地会话记录 |
| 采集依赖 | 使用真实 EEG 时仍需厂商采集软件及其数据服务；默认地址 127.0.0.1:7110 |

V2.0 沿用 0.1.10 的功能与识别规则。公路驾驶分为简单（3 条车道、每排 1 个路障）和困难（5 条车道、每排 3 个路障）。两档都使用动态 1 / 2 秒识别窗，Windows 版使用独立绘制进程，左箭头为 12 Hz，右箭头为 15 Hz。窗口尺寸变化时更新图形缓存，闪烁时仅更新箭头灰度。扑克牌桌在多窗判决首次确认后出牌，按对应有效窗的结束时间计分。

0.1.9 允许使用其余有变化的导联继续选牌、转向和教学识别。纸飞机相邻风门间隔为 6.5 秒。

0.1.8 修复 Windows 内置网关已连接设备、点击开始采集后一直等待的问题。网关先加载识别所需的数值库，再报告就绪。

0.1.7 将教学原理演示切换为与正式牌桌相同的整张牌面明暗刺激和 π/2 初相。支持单张或全部目标演示，频率可调。

0.1.6 将正式牌桌的自由游戏和两关挑战接入双向 FBCCA。以硬件 TRIG 为零点，每轮只对 +0.20 至 +2.20 秒判决，等待 +2.40 秒的右留边到齐后出牌。历史会话仍按原协议回放。

0.1.5 更新纸飞机、原理演示和操作训练的 EEG 处理。三个入口采用同一套硬件 TRIG 对齐的双向 FBCCA，真实右留边为 0.20 秒。纸飞机保留动态 1 / 2 秒窗，原理演示采用 2 秒滑窗，操作训练在 6 秒刺激结束时反馈一次。详细取窗与频带见[项目说明](../README.md)。

## 安装与运行

1. 双击 `Shengong-Shenyou-Setup-V2.0-x64.exe`，选择安装目录并完成安装。
2. 双击桌面“神工-神游”快捷方式启动。
3. 无需另装 Node.js 或 Python；安装完成后启动界面无需互联网。
4. 正式脑控实验前，打开厂商采集软件及数据服务，再在应用中连接设备并开始采集。

安装包和主程序尚未使用代码签名证书。Windows 可能显示“未知发布者”；请核对文件来源与交付目录的 SHA256 校验文件。

`release/2.0.0/win-unpacked/` 是免安装程序目录，双击其中的 `ShengongShenyou.exe` 即可运行。复制到其他电脑时必须复制整个目录，不能只复制主 exe。

## 卸载与数据位置

- Windows 设置 → 应用 → 已安装的应用 → 神工-神游 → 卸载。
- 也可运行安装目录内的 `Uninstall ShengongShenyou.exe`。
- 卸载程序删除软件文件与快捷方式，保留用户文档中的 `BrainGame/Sessions/` 实验会话及应用数据。
- 日志和本地设置位于用户 `%APPDATA%/brain-game-desktop/`。需要清理时，应先备份实验数据，再手动处理相应用户目录。

不将原始 EEG、个人实验报告、开发缓存或分析虚拟环境打入安装包。

## 从源码重新构建

需要 Windows x64、Node.js/npm、Python 3.9 或更新版本及首次下载依赖所需的网络。本项目使用 Python 3.12.14 构建网关。

```powershell
npm ci
npm run typecheck
npm test
npm run dist:win
```

第一次构建网关会创建项目内 `.venv-release`。如果系统 `python` 不是需要的构建版本，可先执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File packaging/build-gateway.ps1 -Python "C:\path\to\python.exe"
```

安装器工具从 electron-builder 官方下载地址获取并校验。网络无法访问时可在构建终端设置镜像，不改变安装程序运行依赖：

```powershell
$env:ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"
npm run dist:win
```

打包文件由 `packaging/electron-builder.yml` 指定，Python 网关使用目录形式，避免单文件网关每次启动解压。文件输出到 `release/版本号/`，不会自动发布到 GitHub。

## 验证

```powershell
python packaging/verify-gateway.py release/2.0.0/win-unpacked/resources/device_gateway/device_gateway.exe
node packaging/verify-app.cjs release/2.0.0/win-unpacked/ShengongShenyou.exe
powershell -NoProfile -ExecutionPolicy Bypass -File packaging/verify-install.ps1
```

这两项检查使用独立目录、移除开发工具搜索路径，验证网关认证与关闭、三个页面切换、内置资源和 preload。不会连接真实 EEG 设备或启动闪烁。交付目录的验证报告记录安装/卸载与构建结果；真实刺激输出、实验诱发效果与实验室电脑长期运行性能仍以实际实验测量为准。

打包参考：[electron-builder NSIS 文档](https://www.electron.build/nsis/)、[PyInstaller 使用文档](https://pyinstaller.org/en/stable/usage.html)。
