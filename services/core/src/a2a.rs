//! A2A Agent Card import/export through the DB (T-A2A-1; field mapping per phase0 05 section 6).
//! Import validates the required proto fields, maps them to the NEXUS shape and stores the card as a DRAFT
//! (pending_verification) profile; nothing is executed and no endpoint is contacted. Export regenerates a card
//! from the mapped fields over the stored raw card, so export -> re-import round-trips the mapped fields.
//! Org-scoped: cards are visible only to the importing org (others get 404).
use crate::auth::{self, AppState};
use crate::canon::{canonical, sha256_hex};
use crate::error::{ApiError, ApiResult};
use crate::registry::{jbody, reply, s, S};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

fn req_strs(v: &Value, fields: &[&str]) -> ApiResult<()> {
    for f in fields { s(v, f)?; }
    Ok(())
}

/// Validate the proto-required fields and map the card to the NEXUS shape (05 section 6).
fn map_card(card: &Value) -> ApiResult<(Vec<Value>, Vec<Value>, Value)> {
    req_strs(card, &["name", "description", "version"])?;
    let ifaces = card["supportedInterfaces"].as_array().filter(|a| !a.is_empty()).ok_or_else(|| ApiError::bad("MISSING_FIELD", "supportedInterfaces (non-empty array)"))?;
    for i in ifaces { req_strs(i, &["url", "protocolBinding", "protocolVersion"])?; }
    let endpoints = ifaces.iter().map(|i| json!({"protocol": "a2a", "url": i["url"], "binding": i["protocolBinding"], "version": i["protocolVersion"]})).collect::<Vec<_>>();
    if !card["capabilities"].is_object() { return Err(ApiError::bad("MISSING_FIELD", "capabilities object")); }
    for m in ["defaultInputModes", "defaultOutputModes"] {
        if card[m].as_array().map(|a| a.is_empty()).unwrap_or(true) { return Err(ApiError::bad("MISSING_FIELD", m)); }
    }
    let sk = card["skills"].as_array().filter(|a| !a.is_empty()).ok_or_else(|| ApiError::bad("MISSING_FIELD", "skills (non-empty array)"))?;
    for k in sk {
        req_strs(k, &["id", "name", "description"])?;
        if k["tags"].as_array().map(|a| a.is_empty()).unwrap_or(true) { return Err(ApiError::bad("MISSING_FIELD", "skill.tags (non-empty array)")); }
    }
    let skills = sk.iter().map(|k| json!({"key": k["id"], "name": k["name"], "description": k["description"], "tags": k["tags"]})).collect::<Vec<_>>();
    let offer = card["capabilities"]["extensions"].as_array().ok().and_then(|es| es.iter().find(|e| e["uri"] == "urn:nexus:ext:offer:v0")).map(|e| e["params"].clone()).unwrap_or(json!({}));
    Ok((endpoints, skills, offer))
}

/// Regenerate a card from the mapped fields over the stored raw card (keeps extensions, security, examples).
fn export_card(raw: &Value, name: &str, desc: &str, version: &str, endpoints: &[Value], skills: &[Value]) -> Value {
    let mut c = raw.clone();
    c["name"] = json!(name); c["description"] = json!(desc); c["version"] = json!(version);
    c["supportedInterfaces"] = json!(endpoints.iter().map(|e| json!({"url": e["url"], "protocolBinding": e["binding"], "protocolVersion": e["version"]})).collect::<Vec<_>>());
    let raw_skills = raw["skills"].as_array().cloned().unwrap_or_default();
    c["skills"] = json!(skills.iter().map(|k| {
        let mut s0 = raw_skills.iter().find(|x| x["id"] == k["key"]).cloned().unwrap_or_else(|| json!({}));
        s0["id"] = k["key"].clone(); s0["name"] = k["name"].clone(); s0["description"] = k["description"].clone(); s0["tags"] = k["tags"].clone();
        s0
    }).collect::<Vec<_>>());
    c
}

pub async fn import_card(State(st): S, h: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let org = auth::bearer_org(&st, &h).await?;
    let rawtxt = String::from_utf8_lossy(&body);
    if rawtxt.contains("\"d\"") || rawtxt.to_uppercase().contains("PRIVATE KEY") { return Err(ApiError::bad("PRIVATE_KEY_MATERIAL", "an Agent Card must not carry key material")); }
    let card = jbody(&body)?;
    if !card.is_object() { return Err(ApiError::bad("BAD_FIELD", "expected an A2A Agent Card object")); }
    let (endpoints, skills, offer) = map_card(&card)?;
    let (name, desc, version) = (s(&card, "name")?, s(&card, "description")?, s(&card, "version")?);
    let provider = card["provider"]["organization"].as_str().map(str::to_string);
    let hash = sha256_hex(&canonical(&card));
    let r = sqlx::query("INSERT INTO a2a_agent_cards(org_id, name, description, version, provider_org, endpoints, skills, offer, raw_card, card_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (org_id, card_hash) DO NOTHING RETURNING id")
        .bind(org).bind(&name).bind(&desc).bind(&version).bind(&provider).bind(json!(&endpoints)).bind(json!(&skills)).bind(&offer).bind(&card).bind(&hash)
        .fetch_optional(&st.pool).await?;
    let Some(r) = r else { return Err(ApiError::conflict("DUPLICATE", "this exact card is already imported by this org")); };
    let id: Uuid = r.get("id");
    Ok(reply(StatusCode::CREATED, json!({"id": id, "status": "pending_verification", "name": name, "version": version, "endpoints": endpoints.len(), "skills": skills.len(), "offer_currency": offer["currency"] })))
}

async fn load(st: &AppState, id: Uuid, org: Uuid) -> ApiResult<sqlx::postgres::PgRow> {
    sqlx::query("SELECT * FROM a2a_agent_cards WHERE id=$1 AND org_id=$2").bind(id).bind(org).fetch_optional(&st.pool).await?.ok_or_else(ApiError::not_found)
}

pub async fn get_card(State(st): S, Path(id): Path<Uuid>, h: HeaderMap) -> ApiResult<Response> {
    let org = auth::bearer_org(&st, &h).await?;
    let r = load(&st, id, org).await?;
    Ok(reply(StatusCode::OK, json!({
        "id": id, "name": r.get::<String,_>("name"), "description": r.get::<String,_>("description"), "version": r.get::<String,_>("version"),
        "provider_org": r.get::<Option<String>,_>("provider_org"), "endpoints": r.get::<Value,_>("endpoints"), "skills": r.get::<Value,_>("skills"),
        "offer": r.get::<Value,_>("offer"), "status": r.get::<String,_>("status"), "card_hash": r.get::<String,_>("card_hash"), "card": r.get::<Value,_>("raw_card"),
    })))
}

pub async fn export_card_handler(State(st): S, Path(id): Path<Uuid>, h: HeaderMap) -> ApiResult<Response> {
    let org = auth::bearer_org(&st, &h).await?;
    let r = load(&st, id, org).await?;
    let card = export_card(&r.get::<Value,_>("raw_card"), &r.get::<String,_>("name"), &r.get::<String,_>("description"), &r.get::<String,_>("version"),
        &serde_json::from_value::<Vec<Value>>(r.get::<Value,_>("endpoints")).unwrap_or_default(), &serde_json::from_value::<Vec<Value>>(r.get::<Value,_>("skills")).unwrap_or_default());
    Ok(reply(StatusCode::OK, card))
}
