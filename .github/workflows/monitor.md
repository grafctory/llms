**goal**

Catch the provider changes of the past month that affect the model clients, so `@grafctory/llms-*` stay drop-ins for the SDKs they wrap.

**scope**

Review the SDK releases, API changelogs and deprecation notices of every connector, as the `provider-review` skill in `.claude/skills/` sets out.

**acceptance criteria**

- [ ] Every source of every connector is reviewed over the window since the previous review closed
- [ ] Every relevant change has a follow-up issue or a range bump
- [ ] A closing comment summarises the findings, including the case where nothing was relevant

**dependencies**

None.

**notes**

Opened monthly by the `monitor.yml` workflow.
