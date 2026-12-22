// Jira: the open tickets assigned to you, read-only (src/jira.ts shows them). It signs in with your email and an
// Atlassian API token, kept in Windows' credential store and only ever sent to Atlassian. The page never gets the
// token back, and tickets are never written to disk.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::WebviewWindow;

// The query: assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC
const SEARCH: &str = "rest/api/3/search/jql?jql=assignee%20%3D%20currentUser()%20AND%20statusCategory%20%21%3D%20Done\
%20ORDER%20BY%20updated%20DESC&fields=summary,status,priority,duedate&maxResults=100";
const VAULT: &str = "Taskbar Pet Jira";
const REFUSED: &str = "Jira didn't accept that email and token. The token may have expired, or be missing read:jira-work.";

#[derive(Serialize, Deserialize, Clone)]
struct Login {
    site: String, // you.atlassian.net
    email: String,
    token: String,
    api: String, // where the token works: Atlassian's gateway (a token with scopes) or the site itself (one without)
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Ticket {
    key: String,
    title: String,
    status: String,
    category: String, // Jira's own: "new" (to do) or "indeterminate" (in progress)
    priority: Option<String>,
    due: Option<String>, // yyyy-mm-dd
    url: String,
}

#[derive(Serialize)]
pub struct Board {
    site: String,
    email: String,
    tickets: Vec<Ticket>,
    more: bool, // there are more than the 100 asked for
}

// None: not connected yet.
#[tauri::command]
pub async fn jira_tickets(window: WebviewWindow) -> Result<Option<Board>, String> {
    run(window, || saved(VAULT).map(|login| board(&login)).transpose()).await
}

#[tauri::command]
pub async fn jira_connect(window: WebviewWindow, site: String, email: String, token: String) -> Result<Board, String> {
    run(window, move || {
        let (login, board) = connect(&site, email.trim(), token.trim())?;
        save(VAULT, &login)?;
        Ok(board)
    })
    .await
}

#[tauri::command]
pub async fn jira_disconnect(window: WebviewWindow) -> Result<(), String> {
    run(window, || forget(VAULT)).await
}

// Off the main thread, as these wait for the network; and only for the pet, not a window showing someone's PDF.
async fn run<T: Send + 'static>(window: WebviewWindow, work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    if window.label() != "main" {
        return Err("not allowed here".into());
    }
    tauri::async_runtime::spawn_blocking(work).await.map_err(|e| e.to_string())?
}

// "you", "you.atlassian.net" or any address copied from Jira. Only Atlassian's own domain, so the token can't be
// sent anywhere else.
fn site_name(typed: &str) -> Option<String> {
    let host = typed.trim().trim_start_matches("https://").trim_start_matches("http://").split(['/', '?', '#']).next()?.to_lowercase();
    let name = host.strip_suffix(".atlassian.net").unwrap_or(&host);
    let ok = !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    ok.then(|| format!("{name}.atlassian.net"))
}

fn connect(site: &str, email: &str, token: &str) -> Result<(Login, Board), String> {
    let site = site_name(site).ok_or("That doesn't look like a Jira address. It's the part before .atlassian.net.")?;
    let (status, about) = get(&format!("https://{site}/_edge/tenant_info"), None)?;
    let cloud = serde_json::from_str::<Value>(&about).ok().and_then(|v| Some(v["cloudId"].as_str()?.to_string()));
    let Some(cloud) = cloud.filter(|_| status == 200) else {
        return Err(format!("There's no Jira at {site}."));
    };
    let mut result = Err(REFUSED.to_string());
    for api in [format!("https://api.atlassian.com/ex/jira/{cloud}"), format!("https://{site}")] {
        let login = Login { site: site.clone(), email: email.into(), token: token.into(), api };
        result = board(&login).map(|board| (login, board));
        if result.is_ok() {
            break;
        }
    }
    result
}

fn board(login: &Login) -> Result<Board, String> {
    let ask = |path: &str| {
        let (status, body) = get(&format!("{}/{path}", login.api), Some(&format!("{}:{}", login.email, login.token)))?;
        match status {
            200 => Ok(body),
            401 | 403 => Err(REFUSED.to_string()),
            _ => Err(format!("Jira answered with an error ({status}). Try again in a bit.")),
        }
    };
    // A site that's open to the public answers a refused token with an empty list, which would look like having no
    // tickets, so it's asked who you are first. (The gateway refuses it outright.)
    if login.api.ends_with(".atlassian.net") {
        ask("rest/api/3/myself")?;
    }
    let (tickets, more) = tickets(&ask(SEARCH)?, &login.site)?;
    Ok(Board { site: login.site.clone(), email: login.email.clone(), tickets, more })
}

fn tickets(body: &str, site: &str) -> Result<(Vec<Ticket>, bool), String> {
    let found: Value = serde_json::from_str(body).map_err(|_| "Jira's answer didn't make sense.")?;
    let issues = found["issues"].as_array().ok_or("Jira's answer had no tickets in it.")?;
    let text = |v: &Value| v.as_str().map(String::from);
    let list = issues.iter().filter_map(|issue| {
        let (key, f) = (text(&issue["key"])?, &issue["fields"]);
        Some(Ticket {
            title: text(&f["summary"]).unwrap_or_default(),
            status: text(&f["status"]["name"]).unwrap_or_default(),
            category: text(&f["status"]["statusCategory"]["key"]).unwrap_or_default(),
            priority: text(&f["priority"]["name"]),
            due: text(&f["duedate"]),
            url: format!("https://{site}/browse/{key}"),
            key,
        })
    });
    Ok((list.collect(), found["isLast"] == false))
}

// One GET through Windows' own web client: (status, body). `login` is "email:token".
#[cfg(windows)]
fn get(url: &str, login: Option<&str>) -> Result<(i32, String), String> {
    use windows::{
        core::{h, HSTRING},
        Foundation::Uri,
        Security::Cryptography::{BinaryStringEncoding, CryptographicBuffer},
        Web::Http::{Filters::*, Headers::HttpCredentialsHeaderValue, HttpClient},
    };
    let utf8 = BinaryStringEncoding::Utf8;
    let request = || -> windows::core::Result<_> {
        let filter = HttpBaseProtocolFilter::new()?;
        filter.SetAllowUI(false)?; // no Windows sign-in box when a token is refused
        filter.SetAllowAutoRedirect(false)?; // the token goes to the address asked for and no further
        filter.SetCookieUsageBehavior(HttpCookieUsageBehavior::NoCookies)?;
        filter.CacheControl()?.SetReadBehavior(HttpCacheReadBehavior::NoCache)?;
        filter.CacheControl()?.SetWriteBehavior(HttpCacheWriteBehavior::NoCache)?; // tickets stay off the disk
        let client = HttpClient::Create(&filter)?;
        let headers = client.DefaultRequestHeaders()?;
        headers.Accept()?.TryParseAdd(h!("application/json"))?;
        if let Some(login) = login {
            let bytes = CryptographicBuffer::ConvertStringToBinary(&HSTRING::from(login), utf8)?;
            let basic = CryptographicBuffer::EncodeToBase64String(&bytes)?;
            headers.SetAuthorization(&HttpCredentialsHeaderValue::CreateFromSchemeWithToken(h!("Basic"), &basic)?)?;
        }
        let answer = client.GetAsync(&Uri::CreateUri(&HSTRING::from(url))?)?.join()?;
        let body = answer.Content()?.ReadAsBufferAsync()?.join()?;
        let text = if body.Length()? == 0 { HSTRING::new() } else { CryptographicBuffer::ConvertBinaryToString(utf8, &body)? };
        Ok((answer.StatusCode()?.0, text.to_string_lossy()))
    };
    request().map_err(|_| "Can't reach Jira. Are you online?".into())
}

// The login as one entry in Windows' credential store (Credential Manager › Web Credentials).
#[cfg(windows)]
fn saved(vault: &str) -> Option<Login> {
    let entry = windows::Security::Credentials::PasswordVault::new().ok()?.FindAllByResource(&vault.into()).ok()?.GetAt(0).ok()?;
    entry.RetrievePassword().ok()?;
    serde_json::from_str(&entry.Password().ok()?.to_string_lossy()).ok()
}

#[cfg(windows)]
fn save(vault: &str, login: &Login) -> Result<(), String> {
    use windows::Security::Credentials::{PasswordCredential, PasswordVault};
    forget(vault)?;
    let secret = serde_json::to_string(login).map_err(|e| e.to_string())?;
    PasswordCredential::CreatePasswordCredential(&vault.into(), &login.email.as_str().into(), &secret.into())
        .and_then(|entry| PasswordVault::new()?.Add(&entry))
        .map_err(|e| format!("Windows couldn't store the login: {}", e.message()))
}

#[cfg(windows)]
fn forget(vault: &str) -> Result<(), String> {
    let store = windows::Security::Credentials::PasswordVault::new().map_err(|e| e.message())?;
    let Ok(entries) = store.FindAllByResource(&vault.into()) else { return Ok(()) }; // an error means there are none
    entries.into_iter().try_for_each(|entry| store.Remove(&entry)).map_err(|e| e.message())
}

#[cfg(not(windows))]
fn get(_: &str, _: Option<&str>) -> Result<(i32, String), String> {
    Err("Jira needs Windows".into())
}
#[cfg(not(windows))]
fn saved(_: &str) -> Option<Login> {
    None
}
#[cfg(not(windows))]
fn save(_: &str, _: &Login) -> Result<(), String> {
    Err("Jira needs Windows".into())
}
#[cfg(not(windows))]
fn forget(_: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_site_is_only_ever_atlassians() {
        for typed in ["acme", "acme.atlassian.net", " https://Acme.atlassian.net/jira/software/projects/AB/boards/1?x=1 "] {
            assert_eq!(site_name(typed).as_deref(), Some("acme.atlassian.net"), "{typed}");
        }
        for typed in ["", "https://", "jira.example.com", "acme.atlassian.net.evil.com", "user@evil", "evil.com#.atlassian.net", "a b"] {
            assert_eq!(site_name(typed), None, "{typed}");
        }
    }

    #[test]
    fn tickets_are_read_from_jiras_answer() {
        let body = r#"{"issues":[
            {"id":"1","key":"AB-7","fields":{"summary":"Fix the café page","status":{"name":"In Review","statusCategory":{"key":"indeterminate"}},"priority":{"name":"High"},"duedate":"2026-12-24"}},
            {"id":"2","key":"AB-9","fields":{"summary":"Later","status":{"name":"Backlog","statusCategory":{"key":"new"}},"priority":null,"duedate":null}}
        ],"nextPageToken":"x","isLast":false}"#;
        let (list, more) = tickets(body, "acme.atlassian.net").unwrap();
        assert!(more);
        assert_eq!(list.len(), 2);
        assert_eq!((list[0].title.as_str(), list[0].status.as_str(), list[0].category.as_str()), ("Fix the café page", "In Review", "indeterminate"));
        assert_eq!(list[0].url, "https://acme.atlassian.net/browse/AB-7");
        assert_eq!((&list[1].priority, &list[1].due), (&None, &None));
        assert_eq!(tickets(r#"{"issues":[],"isLast":true}"#, "x").unwrap(), (vec![], false));
        assert!(tickets("<html>", "x").is_err() && tickets("{}", "x").is_err());
    }

    // The real services, with a login that can't work: it must be refused, never shown as "no tickets". The site is
    // Atlassian's own, and open to the public, so it answers a bad token's search with an empty list.
    #[cfg(windows)]
    #[test]
    fn a_bad_login_is_refused_and_a_made_up_site_is_not_found() {
        let refused = |site: &str| connect(site, "nobody@example.com", "not-a-token").err().unwrap();
        assert_eq!(refused("ecosystem"), REFUSED);
        assert_eq!(refused("no-such-site-taskbar-pet-xyz"), "There's no Jira at no-such-site-taskbar-pet-xyz.atlassian.net.");
    }

    #[cfg(windows)]
    #[test]
    fn the_login_is_kept_replaced_and_forgotten() {
        let vault = "Taskbar Pet Jira test";
        let login = |token: &str| Login { site: "acme.atlassian.net".into(), email: "me@example.com".into(), token: token.into(), api: "https://acme.atlassian.net".into() };
        save(vault, &login("one")).unwrap();
        save(vault, &login("two")).unwrap();
        assert_eq!(saved(vault).unwrap().token, "two");
        forget(vault).unwrap();
        assert!(saved(vault).is_none());
        forget(vault).unwrap(); // nothing there is fine
    }
}
