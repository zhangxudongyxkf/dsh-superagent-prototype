# dsh-superagent

[English](README.md) | 简体中文

> **研究原型，仅供参考，并非 DeepSeek 官方产品。** 这份代码源自我们团队的日常开发工作，其中大部分工程工作由编码智能体完成。请把它当作研究代码，而不是可投入生产的软件。它可能仍包含缺陷，编码风格和工程实践也可能不一致。在你自己的环境中使用之前，请先审阅并作相应调整。
>
> 我们为公开发布做了适配，因此它不同于我们的内部版本，也不同于《Exploring Super-agent Design: Towards a More Autonomous Agent System》一文描述的实现。文章中讨论的一些设计是未来的发展方向，并未在本原型中实现。

dsh-superagent 是一个面向单个 GitHub 仓库的主动型编码智能体，以 bundle 的形式提供给 [DeepSeek Harness](https://www.deepseek.com/en/harness/) 使用。它监听 GitHub，也可以选择监听飞书。当获授权的人向智能体请求工作时，它会创建一个工单，在自己的智能体 Session 和目录中处理，并在原对话中答复，例如提交一个 PR。网页面板会显示哪些事情需要人处理。

它也是一种与智能体协作的方式：**尽可能少占用人的注意力，尽可能多提供价值。** 一个能为整个团队行动的智能体，也可能浪费整个团队的注意力，因此它只在被请求时、或在团队写下的规则允许时行动，只在有人必须行动或可以使用结果时才开口。[docs/000-philosophy.md](docs/000-philosophy.md) 阐述了这个原则，以及它对运维者提出了什么要求。

## 安装

安装步骤很多，所以由智能体和你一起完成。请对你的编码智能体说：

> 阅读本仓库中的 SETUP.md，和我一起安装配置 dsh-superagent。

它每次只问一个简短的问题，一次性展示完整计划，然后安装并配置好一切。它遵循的就是 [SETUP.md](SETUP.md)。

## 文档

请按顺序阅读编号文档；每篇只建立在它之前的文档之上。

- [000 设计哲学](docs/000-philosophy.md)
- [001 领域模型](docs/001-domain.md)
- [002 授权](docs/002-authorization.md)
- [003 执行](docs/003-execution.md)
- [004 提示词](docs/004-prompts.md)
- [005 面板](docs/005-panel.md)
- [006 部署](docs/006-deployment.md)：手动安装、配置、升级与故障排查
- [007 架构](docs/007-architecture.md)
- [008 实践手册](docs/008-cookbook.md)：新增一个来源

## 开发

`pnpm check` 会运行类型检查、测试和构建。

## 许可证

[MIT](LICENSE)
