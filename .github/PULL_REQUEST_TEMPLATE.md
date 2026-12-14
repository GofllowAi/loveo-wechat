## 改了什么 / What changed

<!-- 一两句话说清楚。改了行为的话，说一下以前怎样、现在怎样。 -->

## 检查 / Checklist

- [ ] `node --test "test/*.test.js"` 全部通过 / all tests pass
- [ ] 改了行为的地方加了测试；修 bug 先写了能复现的测试 / tests added for behavior changes
- [ ] 新的界面文字用 `tr()` / `T()` 包了，并补进 `src/i18n/locales/` 的各语言文件（`node scripts/i18n-keys.mjs --missing` 为 0） / new UI text is translated
- [ ] 没有加运行时依赖 / no new runtime dependencies
- [ ] 没有真实的聊天记录、名字、记忆、API Key；截图和示例只用虚构的「小雨和阿伦」 / no real personal data; screenshots use the fictional sample only
