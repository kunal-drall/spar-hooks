# Spar demo video: voice-over script (optional)

ETHGlobal rules: no AI voiceover, no speed-up. `spar-demo.mp4` has on-screen captions and a silent audio track.
To add your own voice: read the lines below while the video plays (QuickTime > File > New Audio Recording,
or Voice Memos), save as voice.m4a, then run `./add-voice.sh voice.m4a` → spar-demo-voice.mp4.
Times are approximate; speak in your own words, the captions carry the facts.

0:00  Title      Spar is a red team for Uniswap v4 hooks.
0:07  Problem    A hook can tell a quote from a real trade: quotes run at gas price zero, with the quoter as the caller,
                 often with an empty tx.origin and a huge gas limit. Wallets and agents set their minimum output from that
                 quote, so a hook can quote 0.3% and charge 18%. 0x flagged most of 84,163 hooks; Enso found 129,070 swaps
                 that got less than quoted.
0:26  Web app    Spar runs the same swap twice on a fork, once as a quote and once as a real trade. Our bait hook shows a
                 1,775 basis-point gap. We also probed 108 live hooks read-only: no false FAILs.
0:47  Probe      This is a live probe on the local fork, real time. Spar changes one signal at a time. With gas price zero
                 or the quoter as caller the hook is honest; in a real trade it takes 18%. Verdict FAIL, signed, posted to
                 VerdictRegistry and tied to the hook's code hash. Agents read it over HTTP or MCP.
1:29  Agent      Now an AI trading agent: swap 0.1 ETH for SPRT at the best price. The naive agent takes the best quote
                 and loses 17.7%. The Spar agent preflights every hook, skips five bad ones, and fills exactly at its quote.
                 Forced through GuardedSwap, the liar reverts with HookNotCleared. The refusal lives in the router.
2:22  Code       GuardedSwap checks every hop: a swap-touching hook needs a PASS, and its code hash must match.
2:34  Users      Agents get an MCP server and a skill, hook teams a CLI, report and badge, routers an API.
2:45  Close      Next: grade every new hook as it appears, for agents, bots and routers.
