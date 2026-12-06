# Project architecture and demonstration

AMV STUDIO AI stores edits in the same project document whether they originate on the timeline, in AI Studio, or through an agent request. The React frontend owns the editor state. The Tauri backend validates project and media operations and supervises FFmpeg, Python analysis workers and the local inference process.

The current source includes changes prepared for the next release. Montage and AI Studio open with a project. Shot review also runs independently from the home screen. Its own authorisation session lets a batch continue through navigation without keeping a closed project’s session active. The catalogue retains compatible cut, motion, semantic and tagging indexes. AI Studio can list them across projects and requests access to the selected source files when it needs to read them. [Installation guide for the available release](INSTALLATION.md)

```mermaid
flowchart LR
  Brief[Editing brief] --> Agent[Local multimodal agent]
  Media[Authorized media] --> Analysis[Shot and music analysis]
  Analysis --> Tools[Typed editor tools]
  Agent --> Tools
  Tools --> Draft[Edit draft and review]
  Draft --> Project[Project timeline and undo history]
  Manual[Manual editing] --> Project
  Project --> Export[Local MP4 export]
```

The agent can inspect selected frames and neighboring cuts, ask the editor to find candidates, and stage supported edits. The project session limits which media the runtime receives. The editor validates each tool request. A draft can be reviewed and then applied as one undoable edit. Narrative judgments remain sensitive to the footage and the model.

## Read the implementation

| What to inspect | Source |
| --- | --- |
| Agent loop, tool schemas, draft and approval rules | [localEditingAgent.ts](../src/localEditingAgent.ts) and [agent tests](../tests/timeline/localEditingAgent.test.mjs) |
| Native API calls, permitted media, local model process and frame extraction | [localAgentApi.ts](../src/localAgentApi.ts) and [local_agent.rs](../src-tauri/src/local_agent.rs) |
| Automatic shot selection and per-section direction | [automaticMontage.ts](../src/automaticMontage.ts) and [studioDirection.ts](../src/studioDirection.ts) |
| Shot indexing, visual measurements and text search | [shot_analysis.rs](../src-tauri/src/shot_analysis.rs), [visual_analysis.rs](../src-tauri/src/visual_analysis.rs) and [semantic_search.rs](../src-tauri/src/semantic_search.rs) |
| Timeline operations and local rendering | [timelineOperations.ts](../src/timelineOperations.ts) and [timeline_export.rs](../src-tauri/src/timeline_export.rs) |

With the source available, `npm run test:agent` exercises the editor’s tool and approval logic with test responses and fixtures. Model quality and acceleration are evaluated separately in the recorded runs. [Build instructions](INSTALLATION.md)

## Optional demonstration

The source map and recorded results can be reviewed without a video. If a video is available, the following sequence shows how a request becomes an edit.

1. Open a project made with original footage or media whose exact license permits the demonstration. Show the media library and a short working edit.
2. Run shot detection and music analysis. Find a candidate and set direction for one passage.
3. Ask the agent to revise a shot. Show the candidate comparison, check the draft, apply it, then undo the change.

## Recorded measurements

These are individual Windows development runs on a GeForce RTX 4070 Ti SUPER. They describe the recorded project and task.

| Task | Result | Context |
| --- | --- | --- |
| Review and replacement of a shot | 29.4 s, four tool calls | Qwen3.5 9B CUDA examined an original shot and a candidate against the same neighbors. The edit kept the other five shots, two locks, music and timeline duration. Undo restored the edit. Total VRAM measured 2,734 MiB before the task, 8,741 MiB at peak and 2,168 MiB afterward. |
| Generate a short edit and revise one section | 40.6 s for a 19-shot proposal, 26.6 s for a build-up draft | Qwen3.5 9B CUDA with a 15.9 s guide and three marked passages. The edit kept the 16 shots outside the build-up. Total VRAM measured 3,796 MiB before the task, 10,730 MiB at peak and 4,012 MiB afterward. |

Both runs used excerpts from *Sintel*. These measurements do not establish a hardware minimum or a general narrative quality score. The source footage and project are excluded from the source distribution. [Sintel and its credits](https://durian.blender.org/)
