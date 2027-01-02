use super::{MediaType, Sequence};
use serde_json::{Value, json};

// Resolve matches OTIO references as literal filenames. Escaped spaces can
// make every numbered shot resolve to the first clip. Keep URL delimiters
// escaped and decode only once (a literal "%20" must remain distinguishable).
fn target_url(url: &str) -> String {
    let Ok(path) = percent_encoding::percent_decode_str(url).decode_utf8() else {
        return url.to_owned();
    };
    path.replace('%', "%25")
        .replace('#', "%23")
        .replace('?', "%3F")
        .replace('\r', "%0D")
        .replace('\n', "%0A")
        .replace('\t', "%09")
}

fn time(value: f64, rate: f64) -> Value {
    json!({"OTIO_SCHEMA":"RationalTime.1","value":value,"rate":rate})
}
fn range(start: f64, length: f64, rate: f64) -> Value {
    json!({"OTIO_SCHEMA":"TimeRange.1","start_time":time(start,rate),"duration":time(length,rate)})
}

pub(super) fn encode(seq: &Sequence<'_>) -> Result<String, String> {
    let fps = seq.rate.fps();
    let mut tracks = Vec::new();
    for lane in &seq.lanes {
        let mut children = Vec::new();
        let mut cursor = 0;
        for cut in &lane.cuts {
            if cut.start > cursor {
                children.push(json!({"OTIO_SCHEMA":"Gap.1","source_range":range(0.0,(cut.start-cursor) as f64,fps)}));
            }
            cursor = cut.end;
            let source = cut.source;
            let speed = cut.clip.playback_rate.unwrap_or(1.0);
            let effects = if speed == 1.0 {
                Vec::new()
            } else {
                vec![
                    json!({"OTIO_SCHEMA":"LinearTimeWarp.1","effect_name":"LinearTimeWarp","time_scalar":speed}),
                ]
            };
            let source_rate = source.rate.fps();
            let available = if source.duration > 0.0 {
                range(0.0, source.duration * source_rate, source_rate)
            } else {
                Value::Null
            };
            // OTIO's source_range duration is the duration on the parent track,
            // even for a LinearTimeWarp. Use project frames to avoid rounding gaps.
            children.push(json!({
                "OTIO_SCHEMA":"Clip.2","name":source.name,
                "enabled":cut.enabled(lane.audio),
                "source_range":range(cut.offset*fps, (cut.end-cut.start) as f64, fps),
                "effects":effects, "active_media_reference_key":"DEFAULT_MEDIA",
                "media_references":{"DEFAULT_MEDIA":{"OTIO_SCHEMA":"ExternalReference.1",
                    "target_url":target_url(&source.url),"available_range":available}},
                "metadata":{"amv_studio":{"clip_id":cut.clip.id,"still":source.kind==MediaType::Image,
                    "source_channel_offset":source.channel_offset,"channels":source.channels,"volume_db":cut.db,"transform":cut.clip.transform,"agent_lock":cut.clip.locked_for_agent}}
            }));
        }
        let name = if lane.audio && lane.track.kind == MediaType::Video {
            format!("{} · Audio", lane.track.name)
        } else {
            lane.track.name.clone()
        };
        tracks.push(
            json!({"OTIO_SCHEMA":"Track.1","kind":if lane.audio {"Audio"}else{"Video"},
            "name":name, "children":children, "metadata":{"amv_studio":{
                "track_id":lane.track.id,"locked":lane.track.locked,"audio":lane.track.audio
            }}}),
        );
    }
    let markers: Vec<_> = seq
        .project
        .timeline
        .markers
        .iter()
        .map(|m| {
            json!({
                "OTIO_SCHEMA":"Marker.2","name":m.label,"comment":m.label,"color":"YELLOW",
                "marked_range":range(m.frame as f64,1.0,fps)
            })
        })
        .collect();
    serde_json::to_string(&json!({"OTIO_SCHEMA":"Timeline.1","name":seq.project.name,
        "global_start_time":time(0.0,fps),
        "tracks":{"OTIO_SCHEMA":"Stack.1","name":"tracks","children":tracks,"markers":markers},
        "metadata":{"amv_studio":{"width":seq.size.0,"height":seq.size.1,"rate":[seq.rate.0,seq.rate.1]}}
    })).map_err(|e| e.to_string())
}
