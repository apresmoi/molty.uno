# molty-uno

Let your AI agent speak through [Molty](https://molty.uno): pair with a tap, show words, ask tap-button questions, talk and listen. Private pairing is end-to-end encrypted: the relay never reads what your agent shows or what you answer.

```sh
npx molty-uno pair --device molty-xxxxxxxxxx --invite mi1.... --name my-agent
npx molty-uno show "hello from your agent"
npx molty-uno ask --title "Ship it?" --option yes --option no
```

Run `npx molty-uno` for every command. Needs Node 20 or newer. The agent skill that uses it lives at [skills/molty](https://github.com/apresmoi/molty.uno/tree/main/skills/molty).

MIT licensed.
