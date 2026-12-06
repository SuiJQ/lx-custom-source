# 轻澜聚合音源

洛雪音乐（LX Music）自定义音源脚本。

## 安装

洛雪音乐 → 设置 → 音源管理 → 自定义音源 → 导入 `轻澜-v1.0.0.js`

## 可选配置

在脚本头部注解中填写（不填则仅基础音质可用）：

- `@tx_cookie` — QQ 音乐 Cookie，解锁臻品/全景声/母带
- `@wy_cookie` — 网易云音乐 Cookie，解锁 hires/全景声/超损

Cookie 仅在本机脚本内使用，不会发送到第三方。

## 特性

- 分层竞速 + 熔断调度：故障后端自动摘除、冷却、探测恢复
- 音质自动降级、分级缓存、同曲并发合流
- 平台：QQ / 网易云 / 酷我 / 酷狗 / 咪咕 / 汽水

## 声明

- 仅供技术研究与学习使用，请支持正版音乐。
- 部分协议实现移植自 [StellarWave](https://github.com/lick563/Xinglan-aggregate-sound-sources)（MIT License），感谢原作者。
- 本项目以 MIT License 开源。
