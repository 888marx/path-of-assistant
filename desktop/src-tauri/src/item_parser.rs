use axum::body::Body;
use axum::extract::State;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::{Arc, OnceLock};

const SECTION_SEP: &str = "--------";
const MAX_RAW_TEXT_CHARS: usize = 20_000;

const ITEM_CLASS_PREFIXES: &[&str] = &[
    "Item Class:",
    "Eşya Sınıfı:",
    "Clase de objeto:",
    "Classe d'objet:",
    "Classe d'objet :",
    "Classe do Item:",
    "物品種類:",
    "物品種類：",
    "アイテムクラス:",
    "アイテムクラス：",
    "아이템 종류:",
];

const RARITY_PREFIXES: &[&str] = &[
    "Rarity:",
    "Nadirlik:",
    "Seltenheit:",
    "Rareté:",
    "Rareté :",
    "Rareza:",
    "Raridade:",
    "Редкость:",
    "稀有度:",
    "稀有度：",
    "レアリティ:",
    "レアリティ：",
    "아이템 희귀도:",
];

const UNCOUNTED_MOD_PREFIXES: &[&str] = &[
    "Bonded:",
    "Minions ",
    "Minyonlar ",
    "Allies ",
    "Companions ",
    "Totems ",
    "Raised Zombies ",
    "Enemies ",
];

const DEFENCE_PREFIX_MAP: &[(&str, &str)] = &[
    ("Armour:", "armour"),
    ("Zırh:", "armour"),
    ("Evasion Rating:", "evasion_rating"),
    ("Kaçınma Puanı:", "evasion_rating"),
    ("Kaçınma:", "evasion_rating"),
    ("Energy Shield:", "energy_shield"),
    ("Enerji Kalkanı:", "energy_shield"),
    ("Runic Ward:", "runic_ward"),
    ("Rünik Koruma:", "runic_ward"),
    ("Block chance:", "block_chance"),
    ("Blok Şansı:", "block_chance"),
    ("Spirit:", "spirit"),
    ("Ruh:", "spirit"),
];

const META_PREFIXES: &[&str] = &[
    "Requirements:",
    "Requires:",
    "Gerektirdiği:",
    "Gereksinimler:",
    "Level:",
    "Seviye:",
    "Str:",
    "Dex:",
    "Int:",
    "Note:",
    "Not:",
];

const FLAG_LINES: &[&str] = &[
    "corrupted",
    "unidentified",
    "mirrored",
    "yozlaşmış",
    "tanımlanmamış",
    "aynalanmış",
];

fn normalize_rarity(raw: &str) -> String {
    match raw.to_lowercase().as_str() {
        "nadir" | "raro" | "희귀" | "稀有" | "レア" => "Rare".to_string(),
        "eşsiz" | "benzersiz" | "único" | "傳奇" | "ユニーク" | "고유" => "Unique".to_string(),
        "büyülü" | "sihirli" | "mágico" | "magique" | "魔法" | "マジック" | "마법" => {
            "Magic".to_string()
        }
        "normal" | "普通" | "中" | "ノーマル" | "일반" => "Normal".to_string(),
        "para birimi" | "objetos monetarios" | "objet monétaire" | "moeda" | "カレンシー"
        | "화폐" => "Currency".to_string(),
        "mücevher" | "taş" | "gema" | "gemme" | "ジェム" | "젬" => "Gem".to_string(),
        _ => raw.to_string(),
    }
}

struct HeaderLabels {
    item_class: Vec<String>,
    rarity: Vec<String>,
}

impl HeaderLabels {
    fn load(data_dir: &Path) -> Self {
        let mut item_class = BTreeSet::new();
        let mut rarity = BTreeSet::new();

        for p in ITEM_CLASS_PREFIXES {
            item_class.insert(p.trim_end_matches([':', '：']).trim().to_lowercase());
        }
        for p in RARITY_PREFIXES {
            rarity.insert(p.trim_end_matches([':', '：']).trim().to_lowercase());
        }

        if let Ok(entries) = std::fs::read_dir(data_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let fname = entry.file_name().to_string_lossy().into_owned();
                if !fname.starts_with("item_text_") || !fname.ends_with(".json") {
                    continue;
                }
                let Ok(text) = std::fs::read_to_string(&path) else {
                    continue;
                };
                let Ok(val) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                if let Some(labels) = val.get("labels").and_then(|v| v.as_object()) {
                    for (local, english) in labels {
                        match english.as_str() {
                            Some("Item Class") => {
                                item_class.insert(local.to_lowercase());
                            }
                            Some("Rarity") => {
                                rarity.insert(local.to_lowercase());
                            }
                            _ => {}
                        }
                    }
                }
            }
        }

        let mut item_class_vec: Vec<String> = item_class.into_iter().collect();
        item_class_vec.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        let rarity_vec: Vec<String> = rarity.into_iter().collect();

        Self {
            item_class: item_class_vec,
            rarity: rarity_vec,
        }
    }
}

struct CompiledRegexes {
    range: Regex,
    number: Regex,
    roll_range: Regex,
    advanced_header: Regex,
    unscalable: Regex,
    alpha_word: Regex,
    rune_suffix: Regex,
    question: Regex,
    res_patterns: Vec<(&'static str, Regex)>,
    highlights: Vec<(&'static str, Regex)>,
}

fn res_regex(english: &str, turkish: &str) -> Regex {
    let eng_part = format!(r"(?:\w+ and )?{english}(?: and \w+)? Resistance");
    let tur_part = format!(r"{turkish}(?: ve \w+)? Diren(?:cine|çlerine)");
    let pattern = if english == "all Elemental Resistances" {
        format!(
            r"(?i)(?:(\+\d+|^-\d+)% to {english}|{turkish} %\+?(\d+)|^{turkish} %(-\d+))"
        )
    } else {
        format!(
            r"(?i)(?:(\+\d+|^-\d+)% to {eng_part}|{tur_part} %\+?(\d+)|^{tur_part} %(-\d+))"
        )
    };
    Regex::new(&pattern).expect("valid resistance regex")
}

fn regexes() -> &'static CompiledRegexes {
    static RE: OnceLock<CompiledRegexes> = OnceLock::new();
    RE.get_or_init(|| CompiledRegexes {
        range: Regex::new(r"(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)").expect("valid range regex"),
        number: Regex::new(r"([+-]?\d+(?:\.\d+)?)").expect("valid number regex"),
        roll_range: Regex::new(r"(\d)\(-?\d+(?:[.,]\d+)?--?\d+(?:[.,]\d+)?\)")
            .expect("valid roll_range regex"),
        advanced_header: Regex::new(r"^\s*\{.*\}\s*$").expect("valid adv header regex"),
        unscalable: Regex::new(r"\s+[—-]\s+Unscalable Value\s*$").expect("valid unscalable regex"),
        alpha_word: Regex::new(r"[A-Za-z]+").expect("valid alpha regex"),
        rune_suffix: Regex::new(r"(?i)\((?:rune|r[uü]n)\)\s*$").expect("valid rune regex"),
        question: Regex::new(r"(?i)\?|\bm[ıiuü](?:y[ıiuü][mz]|s[ıiuü]n(?:[ıiuü]z)?)?\b")
            .expect("valid question regex"),
        res_patterns: vec![
            ("fire", res_regex("Fire", "Ateş")),
            ("cold", res_regex("Cold", "Soğuk")),
            ("lightning", res_regex("Lightning", "Yıldırım")),
            ("chaos", res_regex("Chaos", "Kaos")),
            (
                "all_elemental",
                res_regex("all Elemental Resistances", "Tüm Elemental Dirençlere"),
            ),
        ],
        highlights: vec![
            (
                "max_life",
                Regex::new(r"(?i)\+(\d+) to maximum Life").expect("valid highlight"),
            ),
            (
                "max_mana",
                Regex::new(r"(?i)\+(\d+) to maximum Mana").expect("valid highlight"),
            ),
            (
                "max_es",
                Regex::new(r"(?i)\+(\d+) to maximum Energy Shield").expect("valid highlight"),
            ),
            (
                "max_ward",
                Regex::new(r"(?i)\+(\d+) to maximum Runic Ward").expect("valid highlight"),
            ),
            (
                "spirit",
                Regex::new(r"(?i)\+(\d+) to Spirit").expect("valid highlight"),
            ),
            (
                "movement_speed",
                Regex::new(r"(?i)(\d+)% increased Movement Speed").expect("valid highlight"),
            ),
        ],
    })
}

fn round_2(val: f64) -> f64 {
    (val * 100.0).round() / 100.0
}

fn avg_ranges(text: &str) -> f64 {
    let mut total = 0.0;
    for cap in regexes().range.captures_iter(text) {
        if let (Some(lo), Some(hi)) = (cap.get(1), cap.get(2)) {
            if let (Ok(a), Ok(b)) = (lo.as_str().parse::<f64>(), hi.as_str().parse::<f64>()) {
                total += (a + b) / 2.0;
            }
        }
    }
    total
}

fn normalise_property_number(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == ',' && i > 0 && chars[i - 1].is_ascii_digit() {
            let mut d = 0;
            while i + 1 + d < chars.len() && chars[i + 1 + d].is_ascii_digit() {
                d += 1;
            }
            if d == 3 {
                // Thousands separator: drop comma
                i += 1;
                continue;
            }
            if d == 1 || d == 2 {
                // Decimal comma: replace with dot
                out.push('.');
                i += 1;
                continue;
            }
        }
        out.push(ch);
        i += 1;
    }
    out
}

fn extract_first_float(text: &str) -> Option<f64> {
    let norm = normalise_property_number(text);
    regexes()
        .number
        .captures(&norm)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<f64>().ok())
}

fn strip_advanced_copy(line: &str) -> String {
    let re = regexes();
    let stripped = re.roll_range.replace_all(line, "$1");
    re.unscalable.replace(&stripped, "").trim().to_string()
}

fn split_colon(line: &str) -> Option<(&str, &str)> {
    line.split_once(':').or_else(|| line.split_once('：'))
}

fn has_label(line: &str, labels: &[String]) -> bool {
    let low = line.to_lowercase();
    for label in labels {
        if let Some(rest) = low.strip_prefix(label.as_str()) {
            let trimmed = rest.trim_start();
            if let Some(after) = trimmed
                .strip_prefix(':')
                .or_else(|| trimmed.strip_prefix('：'))
            {
                if !after.trim().is_empty() {
                    return true;
                }
            }
        }
    }
    false
}

fn is_poe_item_text(text: &str) -> bool {
    if !text.contains(SECTION_SEP) {
        return false;
    }
    RARITY_PREFIXES.iter().any(|p| text.contains(p))
        || ITEM_CLASS_PREFIXES.iter().any(|p| text.contains(p))
}

fn split_typed_text(item_text: &str) -> (String, String) {
    let norm = item_text.replace("\r\n", "\n");
    let lines: Vec<&str> = norm.trim().split('\n').collect();
    let Some(last_sep) = lines.iter().rposition(|ln| ln.trim() == SECTION_SEP) else {
        return (lines.join("\n"), String::new());
    };

    let mut end = lines.len();
    let check_limit = (last_sep + 2).min(lines.len());
    if lines[..check_limit].iter().all(|ln| !ln.trim().is_empty()) {
        if let Some(rel) = lines[last_sep + 1..].iter().position(|ln| ln.trim().is_empty()) {
            end = last_sep + 1 + rel;
        }
    }
    if let Some(rel) = lines[last_sep + 1..end]
        .iter()
        .position(|ln| regexes().question.is_match(ln))
    {
        end = last_sep + 1 + rel;
    }

    (
        lines[..end].join("\n").trim().to_string(),
        lines[end..].join("\n").trim().to_string(),
    )
}

fn add_mod_resistances(mod_line: &str, totals: &mut [i64; 4]) {
    // [fire, cold, lightning, chaos]
    for (key, pat) in &regexes().res_patterns {
        if let Some(caps) = pat.captures(mod_line) {
            let mut value: Option<i64> = None;
            for idx in (1..caps.len()).rev() {
                if let Some(m) = caps.get(idx) {
                    if let Ok(v) = m.as_str().parse::<i64>() {
                        value = Some(v);
                        break;
                    }
                }
            }
            if let Some(v) = value {
                match *key {
                    "fire" => totals[0] += v,
                    "cold" => totals[1] += v,
                    "lightning" => totals[2] += v,
                    "chaos" => totals[3] += v,
                    "all_elemental" => {
                        totals[0] += v;
                        totals[1] += v;
                        totals[2] += v;
                    }
                    _ => {}
                }
            }
        }
    }
}

fn parse_single_item(raw_text: &str, labels: &HeaderLabels) -> Option<Value> {
    let cleaned = raw_text.trim().replace("\r\n", "\n");
    let re = regexes();
    let sections: Vec<Vec<String>> = cleaned
        .split(SECTION_SEP)
        .filter_map(|part| {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                return None;
            }
            let lines: Vec<String> = trimmed
                .split('\n')
                .filter(|ln| !ln.trim().is_empty() && !re.advanced_header.is_match(ln))
                .map(strip_advanced_copy)
                .collect();
            if lines.is_empty() {
                None
            } else {
                Some(lines)
            }
        })
        .collect();

    if sections.is_empty() {
        return None;
    }

    let mut item_class: Option<String> = None;
    let mut rarity: Option<String> = None;
    let mut remaining_header: Vec<String> = Vec::new();
    for line in &sections[0] {
        if has_label(line, &labels.item_class) {
            if let Some((_, val)) = split_colon(line) {
                item_class = Some(val.trim().to_string());
            }
        } else if has_label(line, &labels.rarity) {
            if let Some((_, val)) = split_colon(line) {
                rarity = Some(normalize_rarity(val.trim()));
            }
        } else {
            remaining_header.push(line.clone());
        }
    }

    let (name, base_type) = match remaining_header.len() {
        0 => (None, None),
        1 => (
            Some(remaining_header[0].clone()),
            Some(remaining_header[0].clone()),
        ),
        _ => (
            Some(remaining_header[0].clone()),
            Some(remaining_header[1].clone()),
        ),
    };

    let mut item_level: Option<i64> = None;
    let mut quality: i64 = 0;
    let mut sockets: Option<i64> = None;
    let mut properties = Map::new();
    let mut defences = Map::new();
    let mut mods: Vec<String> = Vec::new();

    let mut phys_avg = 0.0;
    let mut fire_avg = 0.0;
    let mut cold_avg = 0.0;
    let mut lightning_avg = 0.0;
    let mut untyped_ele_avg = 0.0;
    let mut chaos_avg = 0.0;
    let mut aps: Option<f64> = None;
    let mut crit_chance: Option<f64> = None;

    for section in &sections[1..] {
        let mut is_meta_section = false;
        let mut section_mods: Vec<String> = Vec::new();

        for line in section {
            if line.starts_with("Quality:") || line.starts_with("Kalite:") {
                if let Some(v) = extract_first_float(line) {
                    quality = v as i64;
                }
                is_meta_section = true;
            } else if line.starts_with("Physical Damage:") || line.starts_with("Fiziksel Hasar:") {
                phys_avg = avg_ranges(line);
                if let Some((_, val)) = line.split_once(':') {
                    properties.insert("physical_damage".to_string(), json!(val.trim()));
                }
                is_meta_section = true;
            } else if line.starts_with("Fire Damage:") || line.starts_with("Ateş Hasarı:") {
                fire_avg += avg_ranges(line);
                if let Some((_, val)) = line.split_once(':') {
                    properties.insert("fire_damage".to_string(), json!(val.trim()));
                }
                is_meta_section = true;
            } else if line.starts_with("Cold Damage:") || line.starts_with("Soğuk Hasarı:") {
                cold_avg += avg_ranges(line);
                if let Some((_, val)) = line.split_once(':') {
                    properties.insert("cold_damage".to_string(), json!(val.trim()));
                }
                is_meta_section = true;
            } else if line.starts_with("Lightning Damage:") || line.starts_with("Yıldırım Hasarı:")
            {
                lightning_avg += avg_ranges(line);
                if let Some((_, val)) = line.split_once(':') {
                    properties.insert("lightning_damage".to_string(), json!(val.trim()));
                }
                is_meta_section = true;
            } else if line.starts_with("Elemental Damage:") || line.starts_with("Elemental Hasar:")
            {
                untyped_ele_avg += avg_ranges(line);
                if let Some((_, val)) = line.split_once(':') {
                    properties.insert("elemental_damage".to_string(), json!(val.trim()));
                }
                is_meta_section = true;
            } else if line.starts_with("Chaos Damage:") || line.starts_with("Kaos Hasarı:") {
                chaos_avg += avg_ranges(line);
                if let Some((_, val)) = line.split_once(':') {
                    properties.insert("chaos_damage".to_string(), json!(val.trim()));
                }
                is_meta_section = true;
            } else if line.starts_with("Attacks per Second:")
                || line.starts_with("Saniye Başına Saldırı:")
            {
                if let Some((_, val)) = line.split_once(':') {
                    if let Some(v) = extract_first_float(val) {
                        aps = Some(v);
                        properties.insert("attacks_per_second".to_string(), json!(v));
                    }
                }
                is_meta_section = true;
            } else if line.starts_with("Critical Hit Chance:")
                || line.starts_with("Critical Strike Chance:")
                || line.starts_with("Kritik Vuruş Şansı:")
            {
                if let Some((_, val)) = line.split_once(':') {
                    if let Some(v) = extract_first_float(val) {
                        crit_chance = Some(v);
                        properties.insert("critical_hit_chance_pct".to_string(), json!(v));
                    }
                }
                is_meta_section = true;
            } else if let Some((_, key)) = DEFENCE_PREFIX_MAP
                .iter()
                .find(|(prefix, _)| line.starts_with(prefix))
            {
                if let Some((_, val)) = line.split_once(':') {
                    if let Some(v) = extract_first_float(val) {
                        defences.insert((*key).to_string(), json!(v));
                    }
                }
                is_meta_section = true;
            } else if line.starts_with("Item Level:") || line.starts_with("Eşya Seviyesi:") {
                if let Some(v) = extract_first_float(line) {
                    item_level = Some(v as i64);
                }
                is_meta_section = true;
            } else if line.starts_with("Sockets:")
                || line.starts_with("Yuvalar:")
                || line.starts_with("Yuva:")
            {
                if let Some((_, raw_sockets)) = line.split_once(':') {
                    let trimmed = raw_sockets.trim();
                    if !trimmed.is_empty() {
                        sockets = Some(re.alpha_word.find_iter(trimmed).count() as i64);
                    }
                }
                is_meta_section = true;
            } else if META_PREFIXES.iter().any(|p| line.starts_with(p)) {
                is_meta_section = true;
            } else if FLAG_LINES.contains(&line.to_lowercase().as_str()) {
                properties.insert(line.to_lowercase(), json!(true));
                is_meta_section = true;
            } else {
                section_mods.push(line.clone());
            }
        }

        if !is_meta_section && !section_mods.is_empty() {
            mods.extend(section_mods);
        }
    }

    let mut out = Map::new();
    out.insert("item_class".to_string(), json!(item_class));
    out.insert("rarity".to_string(), json!(rarity));
    out.insert("name".to_string(), json!(name));
    out.insert("base_type".to_string(), json!(base_type));
    out.insert("item_level".to_string(), json!(item_level));
    out.insert("quality".to_string(), json!(quality));
    out.insert("mods".to_string(), json!(mods));

    if !properties.is_empty() {
        out.insert("properties".to_string(), Value::Object(properties));
    }

    let ele_avg = fire_avg + cold_avg + lightning_avg + untyped_ele_avg;
    if let Some(aps_val) = aps {
        if phys_avg > 0.0 || ele_avg > 0.0 || chaos_avg > 0.0 {
            let pdps = round_2(phys_avg * aps_val);
            let edps = round_2(ele_avg * aps_val);
            let cdps = round_2(chaos_avg * aps_val);
            let total_dps = round_2(pdps + edps + cdps);
            let mut dps = Map::new();
            dps.insert("physical_dps".to_string(), json!(pdps));
            dps.insert("elemental_dps".to_string(), json!(edps));
            dps.insert("chaos_dps".to_string(), json!(cdps));
            dps.insert("total_dps".to_string(), json!(total_dps));
            dps.insert("attacks_per_second".to_string(), json!(aps_val));
            dps.insert("critical_hit_chance_pct".to_string(), json!(crit_chance));
            if fire_avg > 0.0 {
                dps.insert("fire_dps".to_string(), json!(round_2(fire_avg * aps_val)));
            }
            if cold_avg > 0.0 {
                dps.insert("cold_dps".to_string(), json!(round_2(cold_avg * aps_val)));
            }
            if lightning_avg > 0.0 {
                dps.insert(
                    "lightning_dps".to_string(),
                    json!(round_2(lightning_avg * aps_val)),
                );
            }
            out.insert("dps".to_string(), Value::Object(dps));
        }
    }

    if !defences.is_empty() {
        out.insert("defences".to_string(), Value::Object(defences));
    }

    let mut res_totals = [0i64; 4];
    let mut highlights = Map::new();
    let mut rune_mods: Vec<String> = Vec::new();

    for mod_line in &mods {
        if re.rune_suffix.is_match(mod_line) {
            let cleaned_rune = re.rune_suffix.replace(mod_line, "").trim().to_string();
            if !cleaned_rune.is_empty() {
                rune_mods.push(cleaned_rune);
            }
        }
        if UNCOUNTED_MOD_PREFIXES.iter().any(|p| mod_line.starts_with(p)) {
            continue;
        }
        add_mod_resistances(mod_line, &mut res_totals);
        for (stat_key, pat) in &re.highlights {
            if let Some(caps) = pat.captures(mod_line) {
                if let Some(v) = caps.get(1).and_then(|m| m.as_str().parse::<i64>().ok()) {
                    let prev = highlights
                        .get(*stat_key)
                        .and_then(|x| x.as_i64())
                        .unwrap_or(0);
                    highlights.insert((*stat_key).to_string(), json!(prev + v));
                }
            }
        }
    }

    let mut non_zero_res = Map::new();
    for (idx, name) in ["fire", "cold", "lightning", "chaos"].iter().enumerate() {
        if res_totals[idx] != 0 {
            non_zero_res.insert((*name).to_string(), json!(res_totals[idx]));
        }
    }
    if !non_zero_res.is_empty() {
        non_zero_res.insert(
            "total_elemental_res".to_string(),
            json!(res_totals[0] + res_totals[1] + res_totals[2]),
        );
        out.insert("resistances".to_string(), Value::Object(non_zero_res));
    }

    if !highlights.is_empty() {
        out.insert("highlights".to_string(), Value::Object(highlights));
    }
    if !rune_mods.is_empty() {
        out.insert("rune_mods".to_string(), json!(rune_mods));
    }
    if let Some(s) = sockets {
        out.insert("sockets".to_string(), json!(s));
        if s > 0 {
            out.insert(
                "empty_sockets".to_string(),
                json!((s - rune_mods.len() as i64).max(0)),
            );
        }
    }

    Some(Value::Object(out))
}

fn split_item_chunks(normalized: &str, labels: &HeaderLabels) -> Vec<String> {
    let mut chunks: Vec<String> = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    for line in normalized.split('\n') {
        if has_label(line, &labels.item_class) && !current.is_empty() {
            chunks.push(current.join("\n"));
            current.clear();
        }
        current.push(line);
    }
    if !current.is_empty() {
        chunks.push(current.join("\n"));
    }
    chunks
}

fn parse_poe2_items(raw_text: &str, labels: &HeaderLabels) -> Vec<Value> {
    let normalized = raw_text.replace("\r\n", "\n").trim().to_string();
    if normalized.is_empty() {
        return Vec::new();
    }

    let mut items: Vec<Value> = Vec::new();
    for chunk in split_item_chunks(&normalized, labels) {
        let (clean, _typed) = split_typed_text(&chunk);
        if clean.is_empty() || !is_poe_item_text(&clean) {
            continue;
        }
        if let Some(parsed) = parse_single_item(&clean, labels) {
            items.push(parsed);
        }
    }

    if items.is_empty() && is_poe_item_text(&normalized) {
        let (clean, _typed) = split_typed_text(&normalized);
        if let Some(parsed) = parse_single_item(&clean, labels) {
            items.push(parsed);
        }
    }

    items
}

#[derive(Clone)]
pub struct ItemParserState {
    labels: Arc<HeaderLabels>,
}

impl ItemParserState {
    pub fn new(data_dir: impl AsRef<Path>) -> Self {
        Self {
            labels: Arc::new(HeaderLabels::load(data_dir.as_ref())),
        }
    }
}

#[derive(Deserialize)]
pub struct ParseItemRequest {
    pub raw_text: String,
}

pub async fn parse_item_handler(
    State(state): State<ItemParserState>,
    Json(req): Json<ParseItemRequest>,
) -> Response {
    let len = req.raw_text.chars().count();
    if len == 0 || len > MAX_RAW_TEXT_CHARS {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "detail": "raw_text length must be between 1 and 20000 characters." })),
        )
            .into_response();
    }

    let items = parse_poe2_items(&req.raw_text, &state.labels);
    let body = serde_json::to_vec(&json!({ "count": items.len(), "items": items }))
        .unwrap_or_else(|_| b"{\"count\":0,\"items\":[]}".to_vec());

    let mut resp = Response::new(Body::from(body));
    *resp.status_mut() = StatusCode::OK;
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    resp.headers_mut().insert(
        header::HeaderName::from_static("x-poa-engine"),
        HeaderValue::from_static("rust-native"),
    );
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    fn default_labels() -> HeaderLabels {
        HeaderLabels::load(Path::new("__nonexistent__"))
    }

    #[test]
    fn parses_weapon_dps_and_advanced_copy() {
        let raw = "\
Item Class: Bows
Rarity: Rare
Gloom Nock
Warmonger Bow
--------
Quality: +20% (augmented)
Physical Damage: 100-200 (augmented)
Fire Damage: 20-40 (augmented)
Critical Hit Chance: 8,50%
Attacks per Second: 1,50 (augmented)
--------
Item Level: 82
Sockets: S S
--------
{ Prefix Modifier \"Tyrannical\" (Tier: 1) — Damage }
164(155-169)% increased Physical Damage
+2 to Level of all Attack Skills — Unscalable Value
18% increased Physical Damage (rune)";
        let items = parse_poe2_items(raw, &default_labels());
        assert_eq!(items.len(), 1);
        let item = &items[0];
        assert_eq!(item["name"], "Gloom Nock");
        assert_eq!(item["base_type"], "Warmonger Bow");
        assert_eq!(item["quality"], 20);
        assert_eq!(item["item_level"], 82);
        assert_eq!(item["sockets"], 2);
        assert_eq!(item["empty_sockets"], 1);
        assert_eq!(item["dps"]["physical_dps"], 225.0);
        assert_eq!(item["dps"]["fire_dps"], 45.0);
        assert_eq!(item["dps"]["elemental_dps"], 45.0);
        assert_eq!(item["dps"]["total_dps"], 270.0);
        assert_eq!(item["properties"]["critical_hit_chance_pct"], 8.5);
        assert_eq!(item["mods"][0], "164% increased Physical Damage");
        assert_eq!(item["mods"][1], "+2 to Level of all Attack Skills");
        assert_eq!(item["rune_mods"][0], "18% increased Physical Damage");
    }

    #[test]
    fn parses_defences_dual_res_highlights_and_ignores_bonded() {
        let raw = "\
Item Class: Body Armours
Rarity: Rare
Blight Mantle
Rambler Jacket
--------
Evasion Rating: 1,234 (augmented)
Energy Shield: 250
--------
Item Level: 80
--------
+85 to maximum Life
+17% to Cold and Chaos Resistances
+12% to all Elemental Resistances
Bonded: +40 to maximum Life (rune)
Enemies Frozen by you have -8% to Cold Resistance
30% increased Movement Speed";
        let items = parse_poe2_items(raw, &default_labels());
        assert_eq!(items.len(), 1);
        let item = &items[0];
        assert_eq!(item["defences"]["evasion_rating"], 1234.0);
        assert_eq!(item["defences"]["energy_shield"], 250.0);
        assert_eq!(item["highlights"]["max_life"], 85);
        assert_eq!(item["highlights"]["movement_speed"], 30);
        assert_eq!(item["resistances"]["fire"], 12);
        assert_eq!(item["resistances"]["cold"], 29);
        assert_eq!(item["resistances"]["lightning"], 12);
        assert_eq!(item["resistances"]["chaos"], 17);
        assert_eq!(item["resistances"]["total_elemental_res"], 53);
        assert_eq!(item["rune_mods"][0], "Bonded: +40 to maximum Life");
    }

    #[test]
    fn normalises_decimal_and_thousands_commas() {
        assert_eq!(normalise_property_number("1,29 (augmented)"), "1.29 (augmented)");
        assert_eq!(normalise_property_number("1,234"), "1234");
        assert_eq!(normalise_property_number("1,234.5"), "1234.5");
        assert_eq!(normalise_property_number("8,50%"), "8.50%");
    }

    #[test]
    fn splits_multiple_items_and_strips_trailing_question() {
        let raw = "\
Item Class: Rings
Rarity: Rare
Ring One
Ruby Ring
--------
Item Level: 70
--------
+20% to Fire Resistance
Item Class: Rings
Rarity: Unique
Ring Two
Sapphire Ring
--------
Item Level: 75
--------
+25% to Cold Resistance
Which one is better?";
        let items = parse_poe2_items(raw, &default_labels());
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["name"], "Ring One");
        assert_eq!(items[1]["name"], "Ring Two");
        assert_eq!(items[1]["mods"].as_array().unwrap().len(), 1);
    }
}
