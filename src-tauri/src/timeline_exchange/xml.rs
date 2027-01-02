//! Final Cut Pro 7 interchange (xmeml v5), not the separate FCPXML format.
use super::{Cut, MediaType, Rate, Sequence, Source};
use std::collections::{HashMap, HashSet};
use std::fmt::Write;

fn escape(s: &str) -> String {
    s.chars()
        .filter(|&c| {
            matches!(c, '\t' | '\n' | '\r') || c >= ' ' && c != '\u{fffe}' && c != '\u{ffff}'
        })
        .collect::<String>()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn boolean(b: bool) -> &'static str {
    if b { "TRUE" } else { "FALSE" }
}

impl Rate {
    // xmeml only represents whole frame rates or their 1000/1001 variants.
    pub(super) fn xml_rate(self) -> (String, f64) {
        let fps = self.fps();
        let base = fps.round().clamp(1.0, 1000.0);
        let fractional = base * 1000.0 / 1001.0;
        let ntsc = (fps - fractional).abs() < (fps - base).abs();
        (
            format!(
                "<rate><timebase>{base}</timebase><ntsc>{}</ntsc></rate>",
                boolean(ntsc)
            ),
            if ntsc { fractional } else { base },
        )
    }
}

fn timecode(rate: &str) -> String {
    format!(
        "<timecode>{rate}<string>00:00:00:00</string><frame>0</frame><displayformat>NDF</displayformat></timecode>"
    )
}
fn video_format((width, height): (u32, u32), rate: &str) -> String {
    format!(
        "<samplecharacteristics>{rate}<width>{width}</width><height>{height}</height><anamorphic>FALSE</anamorphic><pixelaspectratio>square</pixelaspectratio><fielddominance>none</fielddominance></samplecharacteristics>"
    )
}

fn path_url(url: &str) -> String {
    // Premiere uses the localhost spelling with the Windows drive colon escaped.
    let mut path = url.replacen("file:///", "file://localhost/", 1);
    let prefix = "file://localhost/".len();
    if path.as_bytes().get(prefix + 1) == Some(&b':')
        && path.as_bytes()[prefix].is_ascii_alphabetic()
    {
        path.replace_range(prefix + 1..prefix + 2, "%3a");
    }
    escape(&path)
}

fn file_definition(source: &Source, size: (u32, u32), rate: &str, duration: u64) -> String {
    let mut xml = format!(
        r#"<file id="file-{}"><name>{}</name><pathurl>{}</pathurl>{rate}<duration>{duration}</duration>{}<media>"#,
        source.id,
        escape(&source.name),
        path_url(&source.url),
        timecode(rate)
    );
    if source.kind != MediaType::Audio {
        let size = if source.size.0 > 0 && source.size.1 > 0 {
            source.size
        } else {
            size
        };
        write!(xml, "<video>{}</video>", video_format(size, rate)).unwrap();
    }
    if source.channels > 0 {
        write!(xml, "<audio><samplecharacteristics><depth>16</depth><samplerate>{}</samplerate></samplecharacteristics><channelcount>{}</channelcount></audio>",
            source.sample_rate,source.total_channels).unwrap();
    }
    xml.push_str("</media></file>");
    xml
}

fn effects(xml: &mut String, cut: &Cut<'_>, audio: bool, size: (u32, u32)) {
    let speed = cut.clip.playback_rate.unwrap_or(1.0);
    if speed != 1.0 {
        write!(xml,"<filter><effect><name>Time Remap</name><effectid>timeremap</effectid><effectcategory>motion</effectcategory><effecttype>motion</effecttype><mediatype>{}</mediatype><parameter><parameterid>variablespeed</parameterid><value>0</value></parameter><parameter><parameterid>speed</parameterid><name>speed</name><value>{:.8}</value></parameter><parameter><parameterid>reverse</parameterid><value>FALSE</value></parameter></effect></filter>",
            if audio {"audio"}else{"video"},speed * 100.0).unwrap();
    }
    if audio {
        if cut.db != 0.0 {
            write!(xml,"<filter><effect><name>Audio Levels</name><effectid>audiolevels</effectid><effecttype>filter</effecttype><mediatype>audio</mediatype><parameter><parameterid>level</parameterid><name>Level</name><value>{:.8}</value></parameter></effect></filter>",
                10_f64.powf(cut.db/20.0)).unwrap();
        }
        return;
    }
    let (w, h) = cut.source.size;
    let fit = if w > 0 && h > 0 {
        (f64::from(size.0) / f64::from(w)).min(f64::from(size.1) / f64::from(h))
    } else {
        1.0
    };
    let t = cut.clip.transform;
    let scale = fit * t.map_or(100.0, |t| t.zoom);
    if t.is_some() || scale != 100.0 {
        let (x, y, rotation) =
            t.map_or((0.0, 0.0, 0.0), |t| (t.x / 100.0, t.y / 100.0, t.rotation));
        write!(xml,"<filter><effect><name>Basic Motion</name><effectid>basic</effectid><effectcategory>motion</effectcategory><effecttype>motion</effecttype><mediatype>video</mediatype><parameter><parameterid>scale</parameterid><name>Scale</name><value>{scale:.8}</value></parameter><parameter><parameterid>rotation</parameterid><name>Rotation</name><value>{rotation}</value></parameter><parameter><parameterid>center</parameterid><name>Center</name><value><horiz>{x}</horiz><vert>{y}</vert></value></parameter></effect></filter>").unwrap();
    }
    if let Some(t) = t.filter(|t| t.opacity != 100.0) {
        write!(xml,"<filter><effect><name>Opacity</name><effectid>opacity</effectid><effectcategory>motion</effectcategory><effecttype>motion</effecttype><mediatype>video</mediatype><parameter><parameterid>opacity</parameterid><name>Opacity</name><value>{}</value></parameter></effect></filter>",t.opacity).unwrap();
    }
}

// One clipitem per channel for Premiere, with matching links for the picture
// and every channel. The original source is described only at first use.
struct Item<'a> {
    cut: &'a Cut<'a>,
    id: usize,
}

struct Track<'a> {
    name: &'a str,
    locked: bool,
    channel: u32,
    channels: u32,
    items: Vec<Item<'a>>,
}

pub(super) fn encode(seq: &Sequence<'_>) -> String {
    let (rate, fps) = seq.rate.xml_rate();
    let mut xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmeml>
<xmeml version="5"><sequence id="sequence-1"><name>{}</name><duration>{}</duration>{rate}{}<media>"#,
        escape(&seq.project.name),
        seq.frames,
        timecode(&rate)
    );
    let mut links = HashMap::<&str, String>::new();
    let mut video = Vec::new();
    let mut audio = Vec::new();
    let mut id = 0;
    for lane in &seq.lanes {
        let (kind, tracks) = if lane.audio {
            ("audio", &mut audio)
        } else {
            ("video", &mut video)
        };
        let channels = if lane.audio {
            lane.cuts
                .iter()
                .map(|c| c.source.channels)
                .max()
                .unwrap_or(1)
        } else {
            1
        };
        for channel in 0..channels {
            let mut items = Vec::new();
            for cut in &lane.cuts {
                if lane.audio && channel >= cut.source.channels {
                    continue;
                }
                id += 1;
                items.push(Item { cut, id });
                let link = links.entry(&cut.clip.id).or_default();
                write!(link,"<link><linkclipref>clipitem-{id}</linkclipref><mediatype>{kind}</mediatype><trackindex>{}</trackindex><clipindex>{}</clipindex>",tracks.len()+1,items.len()).unwrap();
                if lane.audio && cut.source.channels == 2 {
                    link.push_str("<groupindex>1</groupindex>");
                }
                link.push_str("</link>");
            }
            tracks.push(Track {
                name: &lane.track.name,
                locked: lane.track.locked,
                channel,
                channels,
                items,
            });
        }
    }
    let mut written = HashSet::new();
    for (is_audio, tracks) in [(false, video), (true, audio)] {
        if is_audio {
            xml.push_str("<audio><numOutputChannels>2</numOutputChannels><format><samplecharacteristics><depth>16</depth><samplerate>48000</samplerate></samplecharacteristics></format>");
        } else {
            write!(
                xml,
                "<video><format>{}</format>",
                video_format(seq.size, &rate)
            )
            .unwrap();
        }
        for track in tracks {
            if is_audio {
                write!(
                    xml,
                    r#"<track currentExplodedTrackIndex="{}" totalExplodedTrackCount="{}">"#,
                    track.channel, track.channels
                )
                .unwrap();
            } else {
                xml.push_str("<track>");
            }
            write!(xml, "<name>{}</name>", escape(track.name)).unwrap();
            for item in track.items {
                let cut = item.cut;
                let source = cut.source;
                // Resolve interprets clipitem trims on the sequence clock.
                // Keep the native rate and duration on the file itself.
                let offset = (cut.offset * fps).round() as u64;
                let used = ((cut.end - cut.start) as f64 * cut.clip.playback_rate.unwrap_or(1.0))
                    .round()
                    .max(1.0) as u64;
                let out = offset.saturating_add(used);
                let duration = ((source.duration * fps).round() as u64).max(out);
                write!(xml,r#"<clipitem id="clipitem-{}"><name>{}</name><enabled>{}</enabled><duration>{duration}</duration>{rate}<start>{}</start><end>{}</end><in>{offset}</in><out>{out}</out>"#,
                    item.id, escape(&source.name), boolean(cut.enabled(is_audio)), cut.start,cut.end).unwrap();
                if source.kind == MediaType::Image {
                    xml.push_str("<stillframe>TRUE</stillframe>");
                }
                if written.insert(source.id) {
                    let (native_rate, native_fps) = source.rate.xml_rate();
                    let native_duration = if source.duration > 0.0 {
                        (source.duration * native_fps).round().max(1.0) as u64
                    } else {
                        (duration as f64 * native_fps / fps).ceil() as u64
                    };
                    xml.push_str(&file_definition(
                        source,
                        seq.size,
                        &native_rate,
                        native_duration,
                    ));
                } else {
                    write!(xml, r#"<file id="file-{}"/>"#, source.id).unwrap();
                }
                if is_audio {
                    write!(xml,"<sourcetrack><mediatype>audio</mediatype><trackindex>{}</trackindex></sourcetrack>",source.channel_offset+track.channel+1).unwrap();
                }
                effects(&mut xml, cut, is_audio, seq.size);
                xml.push_str(&links[cut.clip.id.as_str()]);
                xml.push_str("</clipitem>");
            }
            write!(
                xml,
                "<enabled>TRUE</enabled><locked>{}</locked></track>",
                boolean(track.locked)
            )
            .unwrap();
        }
        xml.push_str(if is_audio { "</audio>" } else { "</video>" });
    }
    xml.push_str("</media>");
    for marker in &seq.project.timeline.markers {
        write!(
            xml,
            "<marker><name>{}</name><in>{}</in><out>-1</out></marker>",
            escape(&marker.label),
            marker.frame
        )
        .unwrap();
    }
    xml.push_str("</sequence></xmeml>");
    xml
}
