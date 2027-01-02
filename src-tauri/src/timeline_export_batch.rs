use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::fs::File;
use std::io::{Seek, SeekFrom};

use super::*;

// Bound decoder contexts and filter queues even when the argument list is short.
const GROUP_SIZE: usize = 16;
// Includes headroom for the encoder, decoder fallback, and graph/output paths.
const INPUT_ARGUMENT_BUDGET: usize = 22_000;
const PCM_FRAME_BYTES: u64 = 8; // stereo f32le

fn input_cost(input: &ExportInput) -> usize {
    // OsStr bytes conservatively bound the UTF-16 units on Windows.
    input.path.as_os_str().len() + 300
}

pub(super) fn needed(plan: &ExportPlan) -> bool {
    plan.inputs.len() > GROUP_SIZE
        || plan.inputs.iter().map(input_cost).sum::<usize>() > INPUT_ARGUMENT_BUDGET
}

struct Section {
    layers: Vec<usize>,
    start: u64,
    end: u64,
}

fn visual_sections(plan: &ExportPlan) -> Vec<Section> {
    let mut boundaries = Vec::new();
    for (index, clip) in plan.clips.iter().enumerate() {
        let start = plan.frame_at(clip.start);
        let end = plan.frame_at(clip.start + clip.duration);
        if clip.video_stream().is_some()
            && start < end
            && !clip.transform.is_some_and(|t| t.opacity == 0.0)
        {
            boundaries.extend([(start, index, true), (end, index, false)]);
        }
    }
    boundaries.push((plan.frame_count(), plan.clips.len(), false));
    boundaries.sort_unstable();
    let mut active = BTreeSet::new();
    let mut start = 0;
    let mut sections: Vec<Section> = Vec::new();
    for (end, index, begins) in boundaries {
        if end > start {
            // Letterboxing, motion and alpha all expose the underlying tracks.
            sections.push(Section {
                layers: active.iter().copied().collect(),
                start,
                end,
            });
            start = end;
        }
        if begins {
            active.insert(index);
        } else {
            active.remove(&index);
        }
    }
    sections
}

fn take_group<T>(remaining: &[T], cost: impl Fn(&T) -> usize) -> (&[T], &[T]) {
    if remaining.is_empty() {
        return (remaining, remaining);
    }
    let mut units = 0;
    let count = remaining
        .iter()
        .take(GROUP_SIZE)
        .take_while(|item| {
            units += cost(item);
            units <= INPUT_ARGUMENT_BUDGET
        })
        .count()
        .max(1);
    remaining.split_at(count)
}

fn add_input(inputs: &mut Vec<ExportInput>, input: &ExportInput) -> usize {
    // Sharing a decoder is safe only when each branch can begin at the same seek.
    if let Some(index) = inputs
        .iter()
        .position(|existing| existing.path == input.path && existing.source_in == input.source_in)
    {
        return index;
    }
    inputs.push(input.clone());
    inputs.len() - 1
}

fn render_video(
    plan: &ExportPlan,
    temporary: &TemporaryExport,
    graph_option: &str,
    decoder: Option<&str>,
    control: &ExportControl,
    stopped: &AtomicBool,
    mut encoder_input: ChildStdin,
) -> Result<(), String> {
    let path = temporary.0.join("video.ffgraph");
    let (width, height) = (plan.width, plan.height);
    let fps = format!("{}/{}", plan.fps_numerator, plan.fps_denominator);
    let sections = visual_sections(plan);
    let mut remaining = sections.as_slice();
    while !remaining.is_empty() {
        control.check()?;
        if stopped.load(Ordering::Acquire) {
            return Ok(());
        }
        let (group, rest) = take_group(remaining, |section| {
            section
                .layers
                .iter()
                .map(|&index| {
                    input_cost(&plan.inputs[plan.clips[index].input_index])
                        .max(INPUT_ARGUMENT_BUDGET / GROUP_SIZE)
                })
                .sum()
        });
        remaining = rest;
        let frames = group.last().unwrap().end - group[0].start;
        let mut graph = String::new();
        let mut inputs = Vec::new();
        for (index, section) in group.iter().enumerate() {
            let length = section.end - section.start;
            let base = format!(
                "color=c=black:s={width}x{height}:r={fps},trim=end_frame={length},format=yuv420p"
            );
            let mut layer = base;
            for (depth, &id) in section.layers.iter().enumerate() {
                let mut clip = plan.clips[id];
                let clip_start = plan.frame_at(clip.start);
                let skip = section.start - clip_start;
                clip.input_index = add_input(&mut inputs, &plan.inputs[clip.input_index]);
                let filter = video_clip_filter(clip, &fps, (width, height), skip..skip + length);
                if section.layers.len() == 1
                    && clip.transform.is_none()
                    && matches!(clip.kind, ExportInputKind::Video { .. })
                {
                    layer = format!(
                        "{filter},pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=black,format=yuv420p"
                    );
                    break;
                }
                let _ = write!(
                    graph,
                    "{layer}[bg{index}_{depth}];{filter}[fg{index}_{depth}];"
                );
                let position = layer_position(clip);
                layer =
                    format!("[bg{index}_{depth}][fg{index}_{depth}]overlay={position}:shortest=1");
            }
            let _ = write!(graph, "{layer}[v{index}];");
        }
        for index in 0..group.len() {
            let _ = write!(graph, "[v{index}]");
        }
        let _ = write!(graph, "concat=n={}:v=1:a=0[vout]", group.len());
        write_export_graph(&path, &graph)?;
        let mut command = ffmpeg_render_command()?;
        command.args(["-filter_complex_threads", "2"]);
        append_ffmpeg_inputs(&mut command, &inputs, decoder, &fps, true);
        GraphArgument::File(graph_option, &path).append_to(&mut command);
        command.args([
            "-map",
            "[vout]",
            "-fps_mode",
            "passthrough",
            "-an",
            "-threads",
            "1",
            "-c:v",
            "rawvideo",
            "-pix_fmt",
            "yuv420p",
            "-f",
            "rawvideo",
            "pipe:1",
        ]);
        let mut pipe_error = false;
        let result = export_process::run(
            &mut command,
            "FFmpeg",
            None,
            || {
                control.check()?;
                if stopped.load(Ordering::Acquire) {
                    return Err("ENCODER_PIPE_CLOSED".into());
                }
                Ok(())
            },
            |mut stdout| match io::copy(&mut stdout, &mut encoder_input) {
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::BrokenPipe | io::ErrorKind::ConnectionReset
                    ) =>
                {
                    pipe_error = true;
                    Ok(0)
                }
                result => result,
            },
        );
        if pipe_error || stopped.load(Ordering::Acquire) {
            // The encoder owns the error report when it closes the input pipe.
            return Ok(());
        }
        let bytes = result?;
        let bytes_per_frame = u64::from(width) * u64::from(height) * 3 / 2;
        if bytes.checked_div(bytes_per_frame) != Some(frames) || bytes % bytes_per_frame != 0 {
            return Err(format!(
                "FFmpeg a échoué : images attendues {frames}, octets décodés {bytes} à partir de l’image {}.",
                group[0].start
            ));
        }
    }
    Ok(())
}

fn audio_inputs(
    plan: &ExportPlan,
    clips: &[ExportClip],
    offset: usize,
) -> (Vec<ExportInput>, Vec<ExportClip>) {
    let mut inputs = Vec::new();
    let clips = clips
        .iter()
        .map(|clip| {
            let input_index = offset + add_input(&mut inputs, &plan.inputs[clip.input_index]);
            ExportClip {
                input_index,
                ..*clip
            }
        })
        .collect();
    (inputs, clips)
}

fn merge_pcm(
    mut reader: impl Read,
    file: &mut File,
    mut offset: u64,
    length: u64,
    previous_end: u64,
    control: &ExportControl,
) -> io::Result<()> {
    let mut incoming = [0; 32 * 1024];
    let mut existing = [0; 32 * 1024];
    let end = offset + length;
    while offset < end {
        control.check().map_err(io::Error::other)?;
        let size = (end - offset).min(incoming.len() as u64) as usize;
        reader.read_exact(&mut incoming[..size])?;
        let overlap = previous_end.saturating_sub(offset).min(size as u64) as usize;
        file.seek(SeekFrom::Start(offset))?;
        if overlap > 0 {
            file.read_exact(&mut existing[..overlap])?;
            let (new_samples, _) = incoming[..overlap].as_chunks_mut::<4>();
            let (old_samples, _) = existing[..overlap].as_chunks::<4>();
            for (new, old) in new_samples.iter_mut().zip(old_samples) {
                let mixed = f32::from_le_bytes(*new) + f32::from_le_bytes(*old);
                *new = mixed.to_le_bytes();
            }
            file.seek(SeekFrom::Start(offset))?;
        }
        file.write_all(&incoming[..size])?;
        offset += size as u64;
    }
    if reader.read(&mut incoming[..1])? != 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Nombre d’échantillons audio inattendu",
        ));
    }
    Ok(())
}

fn render_audio(
    plan: &ExportPlan,
    graph_option: &str,
    graph_path: &Path,
    pcm_path: &Path,
    mut remaining: &[ExportClip],
    control: &ExportControl,
) -> Result<(), String> {
    let mut pcm = OpenOptions::new()
        .create_new(true)
        .read(true)
        .write(true)
        .open(pcm_path)
        .map_err(|error| format!("Impossible de créer le mixage temporaire : {error}"))?;
    let samples = audio_sample(plan.duration);
    // PCM is retained only for an input list that cannot be mixed in the
    // final encoder process.
    pcm.set_len(
        samples
            .checked_mul(PCM_FRAME_BYTES)
            .ok_or("Durée audio hors limites.")?,
    )
    .map_err(|error| format!("Impossible de réserver le mixage temporaire : {error}"))?;
    let mut previous_end = 0;
    while !remaining.is_empty() {
        control.check()?;
        let (group, rest) =
            take_group(remaining, |clip| input_cost(&plan.inputs[clip.input_index]));
        remaining = rest;
        let start = audio_sample(group[0].start);
        let end = group
            .iter()
            .map(|clip| audio_sample(clip.start + clip.duration))
            .max()
            .unwrap();
        let (inputs, clips) = audio_inputs(plan, group, 0);
        let mut graph = String::new();
        append_audio_graph(&mut graph, &clips, start, end - start);
        write_export_graph(graph_path, &graph)?;
        let mut command = ffmpeg_render_command()?;
        command.args(["-filter_complex_threads", "2"]);
        append_ffmpeg_inputs(&mut command, &inputs, None, "", true);
        GraphArgument::File(graph_option, graph_path).append_to(&mut command);
        command.args([
            "-map",
            "[aout]",
            "-c:a",
            "pcm_f32le",
            "-f",
            "f32le",
            "pipe:1",
        ]);
        export_process::run(
            &mut command,
            "FFmpeg",
            None,
            || control.check(),
            |stdout| {
                merge_pcm(
                    stdout,
                    &mut pcm,
                    start * PCM_FRAME_BYTES,
                    (end - start) * PCM_FRAME_BYTES,
                    previous_end,
                    control,
                )
            },
        )?;
        previous_end = previous_end.max(end * PCM_FRAME_BYTES);
    }
    Ok(())
}

pub(super) enum AudioInput {
    None,
    Graph(Vec<ExportInput>),
    Pcm,
}

pub(super) fn prepare_audio(
    plan: &ExportPlan,
    temporary: &TemporaryExport,
    graph_option: &str,
    control: &ExportControl,
    on_mix: impl FnOnce(),
) -> Result<AudioInput, String> {
    if plan.audio.is_none() {
        return Ok(AudioInput::None);
    }
    let mut audio: Vec<_> = plan
        .clips
        .iter()
        .copied()
        .filter(|clip| {
            clip.audio_stream().is_some()
                && audio_sample(clip.start) < audio_sample(clip.start + clip.duration)
        })
        .collect();
    let graph_path = temporary.0.join("audio.ffgraph");
    if take_group(&audio, |clip| input_cost(&plan.inputs[clip.input_index]))
        .1
        .is_empty()
    {
        let (inputs, clips) = audio_inputs(plan, &audio, 1);
        let mut graph = String::new();
        append_audio_graph(&mut graph, &clips, 0, audio_sample(plan.duration).max(1));
        write_export_graph(&graph_path, &graph)?;
        return Ok(AudioInput::Graph(inputs));
    }
    on_mix();
    audio.sort_by(|left, right| left.start.total_cmp(&right.start));
    render_audio(
        plan,
        graph_option,
        &graph_path,
        &temporary.0.join("audio.f32le"),
        &audio,
        control,
    )?;
    Ok(AudioInput::Pcm)
}

pub(super) struct Codecs<'a> {
    pub decoder: Option<&'a str>,
    pub encoder: H264Encoder,
    pub device: Option<&'a Path>,
}

pub(super) fn encode(
    plan: &ExportPlan,
    temporary: &TemporaryExport,
    graph_option: &str,
    audio: &AudioInput,
    codecs: Codecs<'_>,
    control: &ExportControl,
    progress: impl FnMut(f64),
) -> Result<(), String> {
    let Codecs {
        decoder,
        encoder,
        device,
    } = codecs;
    let mut command = ffmpeg_render_command()?;
    command
        .args([
            "-filter_complex_threads",
            "2",
            "-f",
            "rawvideo",
            "-pixel_format",
            "yuv420p",
            "-video_size",
        ])
        .arg(format!("{}x{}", plan.width, plan.height))
        .arg("-framerate")
        .arg(format!("{}/{}", plan.fps_numerator, plan.fps_denominator))
        .args(["-protocol_whitelist", "pipe", "-i", "pipe:0"]);
    let audio_map = match audio {
        AudioInput::None => "",
        AudioInput::Graph(inputs) => {
            append_ffmpeg_inputs(&mut command, inputs, None, "", true);
            GraphArgument::File(graph_option, &temporary.0.join("audio.ffgraph"))
                .append_to(&mut command);
            "[aout]"
        }
        AudioInput::Pcm => {
            command
                .args([
                    "-f",
                    "f32le",
                    "-ar",
                    "48000",
                    "-ac",
                    "2",
                    "-protocol_whitelist",
                    "file",
                    "-i",
                ])
                .arg(temporary.0.join("audio.f32le"));
            "1:a:0"
        }
    };
    command.args(["-map", "0:v:0"]);
    encoder.filter_direct_video(&mut command);
    append_mp4_output(
        &mut command,
        plan,
        encoder,
        device,
        audio_map,
        &temporary.mp4(),
    );
    run_ffmpeg_command(
        &mut command,
        plan,
        control,
        progress,
        Some(|input, stopped: &AtomicBool| {
            render_video(
                plan,
                temporary,
                graph_option,
                decoder,
                control,
                stopped,
                input,
            )
        }),
    )
}
