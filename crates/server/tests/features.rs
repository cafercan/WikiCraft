mod common;

use serde_json::{Value, json};

use common::spawn;

#[tokio::test(flavor = "multi_thread")]
async fn whiteboard_is_one_versioned_drawing_with_page_permissions() {
    use common::peer::Peer;
    use wikicraft_doc_model::ydoc;
    use yrs::sync::{Message, SyncMessage};
    use yrs::types::xml::{Xml, XmlFragment, XmlOut};
    use yrs::{ReadTxn, Transact};

    let app = spawn().await;
    let owner = app.setup().await;
    let (viewer, _) = app.user(&owner, "viewer@example.test", "member").await;
    let (status, space) = app.post(&owner, "/spaces", json!({"key": "BOARD", "name": "Boards", "defaultRole": "viewer"})).await;
    assert_eq!(status, 201, "{space}");
    let parent = &space["homePageId"];
    let new = json!({"spaceKey": "BOARD", "parentId": parent, "title": "Retro", "kind": "whiteboard"});
    assert_eq!(app.post(&viewer, "/pages", new.clone()).await.0, 403);
    assert_eq!(app.post(&owner, "/pages", json!({"spaceKey": "BOARD", "kind": "whiteboard", "markdown": "not a board"})).await.0, 400);
    let (status, board) = app.post(&owner, "/pages", new).await;
    assert_eq!(status, 201, "{board}");
    let url = format!("/pages/{}", board["id"].as_str().unwrap());
    let (_, tree) = app.get(&viewer, "/spaces/BOARD/tree").await;
    assert!(tree["nodes"].as_array().unwrap().iter().any(|n| n["id"] == board["id"] && n["kind"] == "whiteboard" && n["parentId"] == *parent));
    let (status, page) = app.get(&viewer, &url).await;
    assert_eq!(status, 200);
    assert_eq!(page["kind"], "whiteboard");
    assert_eq!(page["content"]["content"][0]["type"], "drawing");

    let content_url = format!("{url}/content");
    let invalid = json!({"content": {"type": "doc", "content": [{"type": "drawing"}, {"type": "drawing"}]}});
    assert_eq!(app.put(&owner, &content_url, invalid).await.0, 400);
    let (status, error) = app.put(&owner, &content_url, json!({"markdown": "# Not a drawing"})).await;
    assert_eq!(status, 400);
    assert_eq!(error["message"], "whiteboard content must be a drawing, not Markdown");
    assert_eq!(app.put(&viewer, &content_url, json!({"content": page["content"]})).await.0, 403);

    let page_id = board["id"].as_str().unwrap();
    let (_, t) = app.post(&owner, "/me/tokens", json!({"name": "whiteboard editor"})).await;
    let (_, vt) = app.post(&viewer, "/me/tokens", json!({"name": "whiteboard viewer"})).await;
    let token = t["token"].as_str().unwrap();
    let mut a = Peer::connect(&app.base, page_id, token).await;
    let mut b = Peer::connect(&app.base, page_id, token).await;
    let mut v = Peer::connect(&app.base, page_id, vt["token"].as_str().unwrap()).await;
    let edit = |peer: &Peer, id: &str, kind: &str| {
        let frag = peer.doc.get_or_insert_xml_fragment(ydoc::FIELD);
        let mut txn = peer.doc.transact_mut();
        let before = txn.state_vector();
        let Some(XmlOut::Element(board)) = frag.get(&txn, 0) else { panic!("missing board") };
        board.insert_attribute(&mut txn, format!("element:{id}"), json!({"id": id, "type": kind, "versionNonce": 1}).to_string());
        Message::Sync(SyncMessage::Update(txn.encode_state_as_update_v1(&before)))
    };
    let viewer_update = edit(&v, "forbidden", "text");
    v.send(viewer_update).await;
    v.send(Message::Sync(SyncMessage::SyncStep1(Default::default()))).await;
    v.pump_until(|m| matches!(m, Message::Sync(SyncMessage::SyncStep2(_)))).await;
    let first = edit(&a, "one", "rectangle");
    let second = edit(&b, "two", "ellipse");
    tokio::join!(a.send(first), b.send(second));
    let scene = app
        .eventually(|| async {
            let (_, page) = app.get(&viewer, &url).await;
            let scene: Value = serde_json::from_str(page["content"]["content"][0]["attrs"]["scene"].as_str()?).unwrap();
            (scene["elements"].as_array()?.len() >= 2).then_some(scene)
        })
        .await;
    assert_eq!(scene["elements"].as_array().unwrap().iter().map(|e| e["id"].as_str().unwrap()).collect::<Vec<_>>(), ["one", "two"]);

    let (status, copy) = app.post(&owner, "/spaces/BOARD/copy", json!({"key": "BOARDCOPY", "name": "Board copy"})).await;
    assert_eq!(status, 201, "{copy}");
    let (_, copied) = app.get(&owner, "/resolve?space=BOARDCOPY&title=Retro").await;
    let (_, copied) = app.get(&owner, &format!("/pages/{}", copied["pageId"].as_str().unwrap())).await;
    assert_eq!(copied["kind"], "whiteboard");
    assert_eq!(serde_json::from_str::<Value>(copied["content"]["content"][0]["attrs"]["scene"].as_str().unwrap()).unwrap(), scene);

    let (status, restored) = app.post(&owner, &format!("{url}/versions/1/restore"), json!({})).await;
    assert_eq!(status, 200, "{restored}");
    let (_, page) = app.get(&viewer, &url).await;
    assert!(page["content"]["content"][0]["attrs"]["scene"].is_null());
    let (_, me) = app.get(&owner, "/me").await;
    let restrict = json!({"restrictions": [{"kind": "view", "subjectType": "user", "subjectId": me["user"]["id"]}]});
    assert_eq!(app.put(&owner, &format!("{url}/restrictions"), restrict).await.0, 204);
    assert_eq!(app.get(&viewer, &url).await.0, 404);
}

#[tokio::test(flavor = "multi_thread")]
async fn whiteboard_timer_is_shared_versioned_and_permission_checked() {
    let app = spawn().await;
    let owner = app.setup().await;
    let (viewer, _) = app.user(&owner, "timer-viewer@example.test", "member").await;
    let (status, space) = app.post(&owner, "/spaces", json!({"key": "RETRO", "name": "Retros", "defaultRole": "viewer"})).await;
    assert_eq!(status, 201, "{space}");
    let (status, board) = app.post(&owner, "/pages", json!({"spaceKey": "RETRO", "title": "Workshop", "kind": "whiteboard"})).await;
    assert_eq!(status, 201, "{board}");
    let page_url = format!("/pages/{}", board["id"].as_str().unwrap());
    let url = format!("{page_url}/timer");
    let start = json!({"revision": 0, "action": "start", "seconds": 120});
    assert_eq!(app.get(&viewer, &url).await, (200, json!({"revision": 0, "status": "idle", "remainingMs": 0})));
    assert_eq!(app.post(&viewer, &url, start.clone()).await.0, 403);
    assert_eq!(app.post(&owner, &url, json!({"revision": 0, "action": "start", "seconds": 0})).await.0, 400);
    assert_eq!(app.post(&owner, &url, json!({"revision": 0, "action": "start", "seconds": 7201})).await.0, 400);
    let home_timer = format!("/pages/{}/timer", space["homePageId"].as_str().unwrap());
    assert_eq!(app.get(&owner, &home_timer).await.0, 400);
    assert_eq!(app.post(&owner, &home_timer, start.clone()).await.0, 400);

    let (status, started) = app.post(&owner, &url, start).await;
    assert_eq!(status, 200, "{started}");
    assert_eq!(started, json!({"revision": 1, "status": "running", "remainingMs": 120000}));
    let pause = json!({"revision": 1, "action": "pause"});
    let (status, paused) = app.post(&owner, &url, pause).await;
    assert_eq!(status, 200, "{paused}");
    assert_eq!(paused["status"], "paused");
    assert_eq!(app.get(&viewer, &url).await, (200, paused.clone()));
    let extend = json!({"revision": 2, "action": "extend"});
    let (a, b) = tokio::join!(app.post(&owner, &url, extend.clone()), app.post(&owner, &url, extend));
    let (winner, stale) = if a.0 == 200 { (a, b) } else { (b, a) };
    assert_eq!(stale.0, 409, "{stale:?}");
    assert_eq!(winner.1, json!({"revision": 3, "status": "paused", "remainingMs": paused["remainingMs"].as_i64().unwrap() + 60_000}));
    let (status, resumed) = app.post(&owner, &url, json!({"revision": 3, "action": "resume"})).await;
    assert_eq!(status, 200, "{resumed}");
    assert_eq!(resumed["status"], "running");
    let (status, reset) = app.post(&owner, &url, json!({"revision": 4, "action": "reset"})).await;
    assert_eq!(status, 200, "{reset}");
    assert_eq!(reset, json!({"revision": 5, "status": "idle", "remainingMs": 0}));

    assert_eq!(app.post(&owner, &url, json!({"revision": 5, "action": "start", "seconds": 1})).await.0, 200);
    let finished = app
        .eventually(|| async {
            let (_, snapshot) = app.get(&viewer, &url).await;
            (snapshot["status"] == "finished").then_some(snapshot)
        })
        .await;
    assert_eq!(finished, json!({"revision": 6, "status": "finished", "remainingMs": 0}));
    assert_eq!(app.get(&owner, &page_url).await.1["version"], 1);
    let (_, me) = app.get(&owner, "/me").await;
    let restrict = json!({"restrictions": [{"kind": "view", "subjectType": "user", "subjectId": me["user"]["id"]}]});
    assert_eq!(app.put(&owner, &format!("{page_url}/restrictions"), restrict).await.0, 204);
    assert_eq!(app.get(&viewer, &url).await.0, 404);
}

#[tokio::test(flavor = "multi_thread")]
async fn whiteboard_text_is_searchable() {
    let app = spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "BOARD", "name": "Boards"})).await;
    let (_, board) = app.post(&owner, "/pages", json!({"spaceKey": "BOARD", "kind": "whiteboard", "title": "Retro"})).await;
    let note = json!({"id": "note", "type": "text", "text": "quokka roadmap", "versionNonce": 1});
    let erased = json!({"id": "gone", "type": "text", "text": "pangolin", "versionNonce": 2, "isDeleted": true});
    let scene = json!({"type": "excalidraw", "version": 2, "elements": [note, erased], "files": {}});
    let content = json!({"type": "doc", "content": [{"type": "drawing", "attrs": {"scene": scene.to_string()}}]});
    assert_eq!(app.put(&owner, &format!("/pages/{}/content", board["id"].as_str().unwrap()), json!({"content": content})).await.0, 200);
    let hits = app
        .eventually(|| async {
            let (_, h) = app.get(&owner, "/search?q=quokka").await;
            (!h.as_array()?.is_empty()).then_some(h)
        })
        .await;
    assert_eq!(hits[0]["pageId"], board["id"]);
    let (_, h) = app.get(&owner, "/search?q=pangolin").await;
    assert!(h.as_array().unwrap().is_empty(), "erased text is not indexed: {h}");
}

#[tokio::test(flavor = "multi_thread")]
async fn templates_create_pages() {
    let app = spawn().await;
    let c = app.setup().await;
    app.post(&c, "/spaces", json!({"key": "TPL", "name": "Templates"})).await;
    let (_, list) = app.get(&c, "/templates?spaceKey=TPL").await;
    assert!(list.as_array().unwrap().iter().any(|t| t["id"] == "builtin:meeting-notes"));
    let (st, page) = app.post(&c, "/pages", json!({"spaceKey": "TPL", "templateId": "builtin:meeting-notes"})).await;
    assert_eq!(st, 201);
    let (_, p) = app.get(&c, &format!("/pages/{}", page["id"].as_str().unwrap())).await;
    assert!(p["title"].as_str().unwrap().starts_with("Meeting notes 20"));
    assert!(p["content"].to_string().contains("Action items"));
    assert!(p["content"].to_string().contains("taskList"));
    // save a page as a space template and use it
    let (st, t) = app.post(&c, "/templates", json!({"name": "Incident review", "pageId": p["id"], "spaceKey": "TPL"})).await;
    assert_eq!(st, 201);
    let (_, page2) = app.post(&c, "/pages", json!({"spaceKey": "TPL", "title": "Incident 42", "templateId": t["id"]})).await;
    let (_, p2) = app.get(&c, &format!("/pages/{}", page2["id"].as_str().unwrap())).await;
    assert_eq!(p2["title"], "Incident 42");
    assert!(p2["content"].to_string().contains("Action items"));
}

#[tokio::test(flavor = "multi_thread")]
async fn notifications_for_mentions_and_watched_pages() {
    let app = spawn().await;
    let owner = app.setup().await;
    let (bob, bob_id) = app.user(&owner, "bob@acme.test", "member").await;
    let (_, sp) = app.post(&owner, "/spaces", json!({"key": "NT", "name": "Notify"})).await;
    let home = sp["homePageId"].as_str().unwrap().to_string();
    // mention in a comment
    let mention = json!({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "hey "}, {"type": "mention", "attrs": {"id": bob_id, "label": "bob"}}]}]});
    app.post(&owner, &format!("/pages/{home}/comments"), json!({"content": mention})).await;
    // mention in page content (persisted through the collaboration room)
    let (st, _) = app.put(&owner, &format!("/pages/{home}/content"), json!({"content": mention})).await;
    assert_eq!(st, 200);
    let n = app
        .eventually(|| async {
            let (_, n) = app.get(&bob, "/notifications").await;
            let kinds: Vec<String> = n["items"].as_array().unwrap().iter().map(|i| i["kind"].as_str().unwrap().to_string()).collect();
            (kinds.contains(&"mention".into()) && kinds.contains(&"page_mention".into())).then_some(n)
        })
        .await;
    assert!(n["unread"].as_u64().unwrap() >= 2);
    // bob now watches the page: an update by the owner notifies him
    let (_, page) = app.get(&bob, &format!("/pages/{home}")).await;
    assert_eq!(page["watching"], true);
    app.put(&owner, &format!("/pages/{home}/content"), json!({"markdown": "changed", "message": "update"})).await;
    let (_, n) = app.get(&bob, "/notifications").await;
    assert!(n["items"].as_array().unwrap().iter().any(|i| i["kind"] == "page_updated"));
    let r = bob.post(app.url("/notifications/read")).json(&json!({})).send().await.unwrap();
    assert_eq!(r.status(), 204);
    let (_, n) = app.get(&bob, "/notifications").await;
    assert_eq!(n["unread"], 0);
    // unwatch
    assert_eq!(app.delete(&bob, &format!("/pages/{home}/watch")).await, 204);
}

#[tokio::test(flavor = "multi_thread")]
async fn attachment_text_is_searchable_and_blog_and_views() {
    use std::io::Write;
    let app = spawn().await;
    let c = app.setup().await;
    let (_, sp) = app.post(&c, "/spaces", json!({"key": "DOCS", "name": "Docs"})).await;
    let home = sp["homePageId"].as_str().unwrap().to_string();
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut z = zip::ZipWriter::new(&mut buf);
        z.start_file("word/document.xml", zip::write::SimpleFileOptions::default()).unwrap();
        z.write_all(br#"<w:document><w:body><w:p><w:r><w:t>The xylophone procurement policy</w:t></w:r></w:p></w:body></w:document>"#).unwrap();
        z.finish().unwrap();
    }
    let form = reqwest::multipart::Form::new().part("file", reqwest::multipart::Part::bytes(buf.into_inner()).file_name("policy.docx"));
    let r = c.post(app.url(&format!("/pages/{home}/attachments"))).multipart(form).send().await.unwrap();
    assert_eq!(r.status(), 201);
    let hits = app
        .eventually(|| async {
            let (_, h) = app.get(&c, "/search?q=xylophone").await;
            (!h.as_array().unwrap().is_empty()).then_some(h)
        })
        .await;
    assert_eq!(hits[0]["pageId"], home.as_str());

    // blog posts are listed per space, not in the page tree
    let (_, b) = app.post(&c, "/pages", json!({"spaceKey": "DOCS", "title": "Release 1.0 is out", "kind": "blog", "markdown": "We shipped!"})).await;
    let (_, blog) = app.get(&c, "/spaces/DOCS/blog").await;
    assert_eq!(blog[0]["id"], b["id"]);
    assert_eq!(blog[0]["excerpt"], "We shipped!");
    let (_, tree) = app.get(&c, "/spaces/DOCS/tree").await;
    assert!(tree["nodes"].as_array().unwrap().iter().all(|n| n["id"] != b["id"]));

    // views are counted
    app.get(&c, &format!("/pages/{home}")).await;
    let (_, p) = app.get(&c, &format!("/pages/{home}")).await;
    assert!(p["views"].as_i64().unwrap() >= 2);
    assert_eq!(p["viewers"], 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn opensearch_description() {
    let app = common::spawn().await;
    let _owner = app.setup().await;
    let r = common::client().get(format!("{}/opensearch.xml", app.base)).send().await.unwrap();
    assert_eq!(r.status(), 200);
    assert!(r.headers()["content-type"].to_str().unwrap().starts_with("application/opensearchdescription+xml"));
    let body = r.text().await.unwrap();
    assert!(body.contains(&format!("template=\"{}/search?q={{searchTerms}}\"", app.base)), "{body}");
    assert!(body.contains("<ShortName>"));
}

#[tokio::test(flavor = "multi_thread")]
async fn changed_since_last_visit() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (member, _) = app.user(&owner, "mia@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "CHG", "name": "Changes"})).await;
    let (_, pg) = app.post(&owner, "/pages", json!({"spaceKey": "CHG", "title": "Policy", "markdown": "v1\n\nStays the same"})).await;
    let pg = pg["id"].as_str().unwrap().to_string();
    // first visit: nothing to report
    let (_, p) = app.get(&member, &format!("/pages/{pg}")).await;
    assert!(p["changedSince"].is_null());
    let v1 = p["version"].as_i64().unwrap();
    // the owner edits twice
    for text in ["v2\n\nStays the same", "v3\n\nStays the same\n\nA new rule"] {
        let (st, _) = app.put(&owner, &format!("/pages/{pg}/content"), json!({"markdown": text})).await;
        assert_eq!(st, 200);
    }
    let (_, p) = app.get(&member, &format!("/pages/{pg}")).await;
    let c = &p["changedSince"];
    assert_eq!(c["version"].as_i64().unwrap(), v1, "{p}");
    assert_eq!(c["versions"], 2);
    assert_eq!(c["editors"], json!(["Owner"]));
    // the blocks to highlight: the changed and the new paragraph, not the unchanged one
    let texts: Vec<String> = c["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|id| {
            let block = p["content"]["content"].as_array().unwrap().iter().find(|b| b["attrs"]["blockId"] == *id).unwrap_or_else(|| panic!("{id} not in {p}"));
            block["content"][0]["text"].as_str().unwrap().to_string()
        })
        .collect();
    assert_eq!(texts, vec!["v3", "A new rule"]);
    // reported once; the editor's own changes are never reported to them
    let (_, p) = app.get(&member, &format!("/pages/{pg}")).await;
    assert!(p["changedSince"].is_null());
    let (_, p) = app.get(&owner, &format!("/pages/{pg}")).await;
    assert!(p["changedSince"].is_null());
}

#[tokio::test(flavor = "multi_thread")]
async fn popular_pages() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (member, _) = app.user(&owner, "pop@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "POP", "name": "Popular"})).await;
    let mk = |t: &'static str| {
        let (app, owner) = (&app, &owner);
        async move { app.post(owner, "/pages", json!({"spaceKey": "POP", "title": t})).await.1["id"].as_str().unwrap().to_string() }
    };
    let (hot, warm, secret) = (mk("Hot page").await, mk("Warm page").await, mk("Secret page").await);
    for (c, id) in [(&owner, &hot), (&member, &hot), (&owner, &warm), (&owner, &secret), (&member, &warm), (&member, &warm)] {
        app.get(c, &format!("/pages/{id}")).await;
    }
    let (_, me) = app.get(&owner, "/me").await;
    let owner_id = me["user"]["id"].as_str().unwrap().to_string();
    app.put(&owner, &format!("/pages/{secret}/restrictions"), json!({"restrictions": [{"kind": "view", "subjectType": "user", "subjectId": owner_id}]})).await;
    let (_, list) = app.get(&member, "/popular").await;
    let titles: Vec<&str> = list.as_array().unwrap().iter().map(|r| r["title"].as_str().unwrap()).collect();
    assert_eq!(titles[..2], ["Warm page", "Hot page"], "by viewers, then views: {list}");
    assert!(!titles.contains(&"Secret page"));
    assert_eq!(list[0]["viewers"], 2);
    assert_eq!(list[0]["views"], 3);

    // label suggestions: most used first, counted over visible pages only
    app.put(&owner, &format!("/pages/{hot}/labels"), json!({"labels": ["runbook", "release"]})).await;
    app.put(&owner, &format!("/pages/{warm}/labels"), json!({"labels": ["runbook"]})).await;
    app.put(&owner, &format!("/pages/{secret}/labels"), json!({"labels": ["reorg-2027", "runbook"]})).await;
    let (_, mine) = app.get(&owner, "/labels?q=r").await;
    assert_eq!(mine, json!([{"name": "runbook", "count": 3}, {"name": "release", "count": 1}, {"name": "reorg-2027", "count": 1}]));
    let (_, theirs) = app.get(&member, "/labels?q=R").await;
    assert_eq!(theirs, json!([{"name": "runbook", "count": 2}, {"name": "release", "count": 1}]), "the restricted page's label stays hidden");
    let (_, none) = app.get(&member, "/labels?q=%25").await;
    assert_eq!(none.as_array().unwrap().len(), 2, "a % is no wildcard: {none}");

    // labels on files: set by editors, on the label's page for those who see the page
    let upload = |c: &reqwest::Client, page: &str, name: &str| {
        let form = reqwest::multipart::Form::new().part("file", reqwest::multipart::Part::bytes(b"%PDF-1.4 x".to_vec()).file_name(name.to_string()));
        c.post(app.url(&format!("/pages/{page}/attachments"))).multipart(form).send()
    };
    let a: serde_json::Value = upload(&owner, &hot, "runbook.pdf").await.unwrap().json().await.unwrap();
    let a = a[0]["id"].as_str().unwrap().to_string();
    let s: serde_json::Value = upload(&owner, &secret, "salaries.pdf").await.unwrap().json().await.unwrap();
    let s = s[0]["id"].as_str().unwrap().to_string();
    let (st, l) = app.put(&owner, &format!("/attachments/{a}/labels"), json!({"labels": ["Runbook", "pdf", "runbook", "on call"]})).await;
    assert_eq!(st, 200, "{l}");
    assert_eq!(l, json!(["on-call", "pdf", "runbook"]));
    app.put(&owner, &format!("/attachments/{s}/labels"), json!({"labels": ["pdf"]})).await;
    let (_, atts) = app.get(&member, &format!("/pages/{hot}/attachments")).await;
    assert_eq!(atts[0]["labels"], json!(["on-call", "pdf", "runbook"]));
    let (_, files) = app.get(&member, "/labels/pdf/attachments").await;
    assert_eq!(files.as_array().unwrap().iter().map(|f| f["filename"].as_str().unwrap()).collect::<Vec<_>>(), vec!["runbook.pdf"], "{files}");
    assert_eq!(files[0]["pageTitle"], "Hot page");
    assert_eq!(app.get(&owner, "/labels/pdf/attachments").await.1.as_array().unwrap().len(), 2);
    let (_, sugg) = app.get(&member, "/labels?q=pd").await;
    assert_eq!(sugg, json!([{"name": "pdf", "count": 1}]), "file labels are suggested too");
    let too_many: Vec<String> = (0..21).map(|i| format!("l{i}")).collect();
    assert_eq!(app.put(&owner, &format!("/attachments/{a}/labels"), json!({ "labels": too_many })).await.0, 400);
}

#[tokio::test(flavor = "multi_thread")]
async fn search_filters_and_comments() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (member, member_id) = app.user(&owner, "fil@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "FLT", "name": "Filters"})).await;
    let (_, a) = app.post(&owner, "/pages", json!({"spaceKey": "FLT", "title": "Gateway timeouts", "markdown": "zircon gateway"})).await;
    let a = a["id"].as_str().unwrap().to_string();
    let (_, b) = app.post(&member, "/pages", json!({"spaceKey": "FLT", "title": "Gateway announcement", "kind": "blog", "markdown": "zircon release"})).await;
    let b = b["id"].as_str().unwrap().to_string();
    app.put(&owner, &format!("/pages/{a}/labels"), json!({"labels": ["incident"]})).await;
    // comments are searchable as part of their page
    app.post(&member, &format!("/pages/{a}/comments"), json!({"text": "seen again with obsidianwolf traffic"})).await;
    let hits = |q: String| {
        let (app, owner) = (&app, &owner);
        async move {
            let (_, r) = app.get(owner, &format!("/search?q={q}")).await;
            r.as_array().unwrap().iter().map(|h| h["title"].as_str().unwrap().to_string()).collect::<Vec<_>>()
        }
    };
    app.eventually(|| async { (hits("obsidianwolf".into()).await == vec!["Gateway timeouts"]).then_some(()) }).await;
    app.eventually(|| async { (hits("zircon".into()).await.len() == 2).then_some(()) }).await;
    assert_eq!(hits("zircon&kind=blog".into()).await, vec!["Gateway announcement"]);
    assert_eq!(hits("zircon&label=Incident".into()).await, vec!["Gateway timeouts"]);
    assert_eq!(hits(format!("zircon&contributor={member_id}")).await, vec!["Gateway announcement"]);
    assert_eq!(hits("zircon&days=7".into()).await.len(), 2);
    sqlx::query("UPDATE pages SET updated_at = now() - interval '30 days' WHERE id = $1::uuid").bind(&b).execute(&app.state.db).await.unwrap();
    assert_eq!(hits("zircon&days=7".into()).await, vec!["Gateway timeouts"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn search_names_the_file_with_the_words() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (other, _) = app.user(&owner, "nofile@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "FIL", "name": "Files", "defaultRole": "viewer"})).await;
    let (_, p) = app.post(&owner, "/pages", json!({"spaceKey": "FIL", "title": "Warehouse", "markdown": "The marmot stock"})).await;
    let page = p["id"].as_str().unwrap().to_string();
    for (name, text) in [("list.txt", "Inventory: <b>quokka</b> deployments"), ("other.txt", "nothing here"), ("wombat.txt", "marmot")] {
        let form = reqwest::multipart::Form::new().part("file", reqwest::multipart::Part::bytes(text.as_bytes().to_vec()).file_name(name));
        assert_eq!(owner.post(app.url(&format!("/pages/{page}/attachments"))).multipart(form).send().await.unwrap().status(), 201);
    }
    let search = |q: &'static str| {
        let (app, owner) = (&app, &owner);
        async move { app.get(owner, &format!("/search?q={q}")).await.1 }
    };
    // (none while the page isn't found yet)
    let names = |h: &Value| h[0]["files"].as_array().into_iter().flatten().map(|f| f["filename"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    // only in the file; its text is escaped
    let h = app
        .eventually(|| async {
            let h = search("quokka").await;
            (h.as_array().unwrap().len() == 1).then_some(h)
        })
        .await;
    assert_eq!((names(&h), h[0]["inPage"].as_bool()), (vec!["list.txt".to_string()], Some(false)), "{h}");
    assert_eq!(h[0]["files"][0]["snippet"], "Inventory: &lt;b&gt;<b>quokka</b>&lt;/b&gt; deployments");
    // another form of the word, and the start of one
    assert_eq!(names(&search("deployment").await), ["list.txt"]);
    assert_eq!(names(&search("quok").await), ["list.txt"]);
    // one word on the page, the other in a file
    let h = search("stock%20quokka").await;
    assert_eq!((names(&h), h[0]["inPage"].as_bool()), (vec!["list.txt".to_string()], Some(true)), "{h}");
    // by the file's name, which has no text around it
    app.eventually(|| async { (names(&search("wombat").await) == ["wombat.txt"]).then_some(()) }).await;
    assert_eq!(search("wombat").await[0]["files"][0]["snippet"], "");
    // the page's own words
    let h = search("warehouse").await;
    assert_eq!((names(&h).len(), h[0]["inPage"].as_bool()), (0, Some(true)), "{h}");
    // a page that may not be seen doesn't tell about its files
    assert_eq!(app.get(&other, "/search?q=quokka").await.1.as_array().unwrap().len(), 1);
    let (_, me) = app.get(&owner, "/me").await;
    let only_me = json!({"restrictions": [{"kind": "view", "subjectType": "user", "subjectId": me["user"]["id"]}]});
    app.put(&owner, &format!("/pages/{page}/restrictions"), only_me).await;
    assert_eq!(app.get(&other, "/search?q=quokka").await.1, json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn search_finds_dotted_capital_i() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "TR", "name": "Turkish"})).await;
    app.post(&owner, "/pages", json!({"spaceKey": "TR", "title": "İthalat Kayıtları", "markdown": "İstanbul limanı"})).await;
    app.eventually(|| async { (app.get(&owner, "/search?q=liman").await.1.as_array().unwrap().len() == 1).then_some(()) }).await;
    // as written, in lower case, in capitals without the dot, and while typing; title and text
    for q in ["%C4%B0thalat", "ithalat", "ITHALAT", "itha", "%C4%B0stanbul", "istanbul", "istan"] {
        let (_, r) = app.get(&owner, &format!("/search?q={q}")).await;
        assert_eq!(r.as_array().unwrap().len(), 1, "{q}: {r}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn markdown_conversion_for_paste() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (st, r) = app.post(&owner, "/markdown", json!({"markdown": "## Title\n\n- [ ] task\n\n| a | b |\n|---|---|\n| 1 | 2 |\n"})).await;
    assert_eq!(st, 200);
    let kinds: Vec<&str> = r["content"]["content"].as_array().unwrap().iter().map(|n| n["type"].as_str().unwrap()).collect();
    assert_eq!(kinds, vec!["heading", "taskList", "table"]);
    assert_ne!(app.post(&common::client(), "/markdown", json!({"markdown": "x"})).await.0, 200, "signed-in only");
}

#[tokio::test(flavor = "multi_thread")]
async fn versioned_api_path() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let r = owner.get(format!("{}/api/v1/me", app.base)).send().await.unwrap();
    assert_eq!(r.status(), 200);
    let me: serde_json::Value = r.json().await.unwrap();
    assert_eq!(me["user"]["email"], "owner@acme.test");
    let spec = reqwest::get(format!("{}/api/v1/openapi.yaml", app.base)).await.unwrap().text().await.unwrap();
    assert!(spec.contains("url: /api/v1"));
}

#[tokio::test(flavor = "multi_thread")]
async fn muted_notification_kinds() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (member, _) = app.user(&owner, "mute@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "MUTE", "name": "Mute"})).await;
    let (_, pg) = app.post(&member, "/pages", json!({"spaceKey": "MUTE", "title": "Watched"})).await;
    let pg = pg["id"].as_str().unwrap().to_string();
    app.put(&member, &format!("/pages/{pg}/like"), json!({})).await;
    let (_, prefs) = app.get(&member, "/me/preferences").await;
    assert!(prefs["kinds"].as_array().unwrap().iter().any(|k| k == "comment"));
    assert_eq!(app.put(&member, "/me/preferences", json!({"muted": ["bogus"]})).await.0, 400);
    let (st, prefs) = app.put(&member, "/me/preferences", json!({"muted": ["comment", "like"]})).await;
    assert_eq!(st, 200);
    assert_eq!(prefs["muted"], json!(["comment", "like"]));
    // the creator watches their page: comments would notify them
    app.post(&owner, &format!("/pages/{pg}/comments"), json!({"text": "Looks good"})).await;
    app.put(&owner, &format!("/pages/{pg}/like"), json!({})).await;
    let kinds = |v: &Value| v["items"].as_array().unwrap().iter().map(|i| i["kind"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    let (_, n) = app.get(&member, "/notifications").await;
    assert!(!kinds(&n).contains(&"comment".to_string()) && !kinds(&n).contains(&"like".to_string()), "{n}");
    app.put(&member, "/me/preferences", json!({"muted": []})).await;
    let (_, n) = app.get(&member, "/notifications").await;
    assert!(kinds(&n).contains(&"comment".to_string()), "unmuting shows them again: {n}");
}

#[tokio::test(flavor = "multi_thread")]
async fn saved_searches() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (other, _) = app.user(&owner, "ss@acme.test", "member").await;
    assert_eq!(app.post(&owner, "/me/searches", json!({"name": "x", "params": "space=ENG"})).await.0, 400, "needs a query");
    let (st, s) = app.post(&owner, "/me/searches", json!({"name": "Recent runbooks", "params": "?q=runbook&days=30&evil=1&label=ops"})).await;
    assert_eq!(st, 201);
    assert_eq!(s["params"], "q=runbook&days=30&label=ops", "unknown parameters are dropped");
    let (_, list) = app.get(&owner, "/me/searches").await;
    assert_eq!(list.as_array().unwrap().len(), 1);
    let (_, theirs) = app.get(&other, "/me/searches").await;
    assert_eq!(theirs.as_array().unwrap().len(), 0, "searches are personal");
    let id = s["id"].as_str().unwrap();
    assert_eq!(app.delete(&other, &format!("/me/searches/{id}")).await, 204);
    assert_eq!(app.get(&owner, "/me/searches").await.1.as_array().unwrap().len(), 1, "others can't delete it");
    assert_eq!(app.delete(&owner, &format!("/me/searches/{id}")).await, 204);
    assert_eq!(app.get(&owner, "/me/searches").await.1.as_array().unwrap().len(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn watching_a_space() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (fan, _) = app.user(&owner, "fan@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "NEWS", "name": "News"})).await;
    let (_, s) = app.get(&fan, "/spaces/NEWS").await;
    assert_eq!(s["watching"], false);
    assert_eq!(app.put(&fan, "/spaces/NEWS/watch", json!({})).await.0, 204);
    let (_, s) = app.get(&fan, "/spaces/NEWS").await;
    assert_eq!(s["watching"], true);
    let (_, pg) = app.post(&owner, "/pages", json!({"spaceKey": "NEWS", "title": "Launch day"})).await;
    let pg = pg["id"].as_str().unwrap().to_string();
    app.put(&owner, &format!("/pages/{pg}/content"), json!({"markdown": "It's live."})).await;
    let (_, n) = app.get(&fan, "/notifications").await;
    let kinds: Vec<&str> = n["items"].as_array().unwrap().iter().map(|i| i["kind"].as_str().unwrap()).collect();
    assert!(kinds.contains(&"page_created") && kinds.contains(&"page_updated"), "{n}");
    // restricted pages stay invisible to space watchers
    let (_, me) = app.get(&owner, "/me").await;
    let owner_id = me["user"]["id"].as_str().unwrap().to_string();
    let (_, secret) = app.post(&owner, "/pages", json!({"spaceKey": "NEWS", "title": "Embargoed"})).await;
    let secret = secret["id"].as_str().unwrap().to_string();
    app.put(&owner, &format!("/pages/{secret}/restrictions"), json!({"restrictions": [{"kind": "view", "subjectType": "user", "subjectId": owner_id}]})).await;
    let (_, n) = app.get(&fan, "/notifications").await;
    assert!(!n.to_string().contains("Embargoed"));
    assert_eq!(app.delete(&fan, "/spaces/NEWS/watch").await, 204);
    let (_, s) = app.get(&fan, "/spaces/NEWS").await;
    assert_eq!(s["watching"], false);
}

#[tokio::test(flavor = "multi_thread")]
async fn space_default_template() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "MTG", "name": "Meetings"})).await;
    assert_eq!(app.patch(&owner, "/spaces/MTG", json!({"defaultTemplate": "builtin:nope"})).await.0, 400);
    let (st, s) = app.patch(&owner, "/spaces/MTG", json!({"defaultTemplate": "builtin:meeting-notes"})).await;
    assert_eq!(st, 200, "{s}");
    assert_eq!(s["defaultTemplate"], "builtin:meeting-notes");
    let (_, pg) = app.post(&owner, "/pages", json!({"spaceKey": "MTG", "title": "Sync"})).await;
    let (_, p) = app.get(&owner, &format!("/pages/{}", pg["id"].as_str().unwrap())).await;
    assert!(p["content"]["content"].as_array().unwrap().len() > 2, "starts from the template: {p}");
    let (_, pg) = app.post(&owner, "/pages", json!({"spaceKey": "MTG", "title": "Empty", "blank": true})).await;
    let (_, p) = app.get(&owner, &format!("/pages/{}", pg["id"].as_str().unwrap())).await;
    assert!(p["content"]["content"].as_array().unwrap().len() <= 1, "blank stays blank: {p}");
    app.patch(&owner, "/spaces/MTG", json!({"defaultTemplate": ""})).await;
    let (_, s) = app.get(&owner, "/spaces/MTG").await;
    assert!(s["defaultTemplate"].is_null());
}

#[tokio::test(flavor = "multi_thread")]
async fn template_for_pages_below_a_page() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (viewer, _) = app.user(&owner, "vi@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "ENG", "name": "Engineering", "defaultRole": "viewer"})).await;
    app.patch(&owner, "/spaces/ENG", json!({"defaultTemplate": "builtin:how-to"})).await;
    let (_, inc) = app.post(&owner, "/pages", json!({"spaceKey": "ENG", "title": "Incidents", "blank": true})).await;
    let inc = inc["id"].as_str().unwrap().to_string();
    let (_, y) = app.post(&owner, "/pages", json!({"spaceKey": "ENG", "title": "2026", "parentId": inc, "blank": true})).await;
    let year = y["id"].as_str().unwrap().to_string();

    // only editors set it, to a template that exists
    assert_ne!(app.patch(&viewer, &format!("/pages/{inc}"), json!({"childTemplate": "builtin:postmortem"})).await.0, 204);
    assert_eq!(app.patch(&owner, &format!("/pages/{inc}"), json!({"childTemplate": "builtin:nope"})).await.0, 400);
    assert_eq!(app.patch(&owner, &format!("/pages/{inc}"), json!({"childTemplate": "builtin:postmortem"})).await.0, 204);
    assert_eq!(app.get(&owner, &format!("/pages/{inc}")).await.1["childTemplate"], "builtin:postmortem");

    // the nearest page above decides, then the space
    let (_, d) = app.get(&owner, &format!("/spaces/ENG/default-template?parentId={year}")).await;
    assert_eq!(d["templateId"], "builtin:postmortem");
    assert_eq!(d["from"]["title"], "Incidents");
    let (_, d) = app.get(&owner, "/spaces/ENG/default-template").await;
    assert_eq!(d, json!({"templateId": "builtin:how-to", "from": "space"}));
    let text = |v: &Value| v["content"].to_string();
    let (_, pg) = app.post(&owner, "/pages", json!({"spaceKey": "ENG", "title": "Outage", "parentId": year})).await;
    let (_, p) = app.get(&owner, &format!("/pages/{}", pg["id"].as_str().unwrap())).await;
    let heading = "Root cause".to_string();
    assert!(text(&p).contains(&heading), "starts from the postmortem template: {p}");
    let (_, pg) = app.post(&owner, "/pages", json!({"spaceKey": "ENG", "title": "Blank one", "parentId": year, "blank": true})).await;
    let (_, p) = app.get(&owner, &format!("/pages/{}", pg["id"].as_str().unwrap())).await;
    assert!(!text(&p).contains(&heading), "blank stays blank");
    // copies keep it; clearing falls back to the space
    let (_, c) = app.post(&owner, &format!("/pages/{inc}/copy"), json!({})).await;
    assert_eq!(app.get(&owner, &format!("/pages/{}", c["id"].as_str().unwrap())).await.1["childTemplate"], "builtin:postmortem");
    app.patch(&owner, &format!("/pages/{inc}"), json!({"childTemplate": ""})).await;
    let (_, d) = app.get(&owner, &format!("/spaces/ENG/default-template?parentId={year}")).await;
    assert_eq!(d["templateId"], "builtin:how-to");
}

#[tokio::test(flavor = "multi_thread")]
async fn page_ownership() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (_, ed_id) = app.user(&owner, "ed@acme.test", "member").await;
    let (_, vi_id) = app.user(&owner, "vi@acme.test", "member").await;
    let (_, sp) = app.post(&owner, "/spaces", json!({"key": "OWN", "name": "Own", "defaultRole": "none"})).await;
    let _ = sp;
    app.put(
        &owner,
        "/spaces/OWN/permissions",
        json!({"grants": [{"subjectType": "user", "subjectId": ed_id, "role": "editor"}, {"subjectType": "user", "subjectId": vi_id, "role": "viewer"}]}),
    )
    .await;
    let (_, pg) = app.post(&owner, "/pages", json!({"spaceKey": "OWN", "title": "Policy"})).await;
    let pg = pg["id"].as_str().unwrap().to_string();
    let (_, p) = app.get(&owner, &format!("/pages/{pg}")).await;
    assert_eq!(p["ownerName"], "Owner", "the creator owns it at first");
    assert_eq!(app.put(&owner, &format!("/pages/{pg}/owner"), json!({"userId": vi_id})).await.0, 400, "viewers can't own it");
    let (st, r) = app.put(&owner, &format!("/pages/{pg}/owner"), json!({"userId": ed_id})).await;
    assert_eq!(st, 200, "{r}");
    let (_, p) = app.get(&owner, &format!("/pages/{pg}")).await;
    assert_eq!(p["ownerId"], ed_id.as_str());
    assert_eq!(p["ownerName"], "ed");
}

#[tokio::test(flavor = "multi_thread")]
async fn link_previews() {
    // a little site: an HTML page, a redirect to it, and a binary file
    let site = axum::Router::new()
        .route(
            "/post",
            axum::routing::get(|| async {
                (
                    [("content-type", "text/html; charset=utf-8")],
                    "<html><head><title>x</title><meta property=\"og:title\" content=\"Quarterly results\"><meta name=\"description\" content=\"Revenue up 12%\"></head></html>",
                )
            }),
        )
        .route("/old", axum::routing::get(|| async { (axum::http::StatusCode::MOVED_PERMANENTLY, [("location", "/post")]) }))
        .route("/file", axum::routing::get(|| async { ([("content-type", "application/zip")], vec![0u8; 10]) }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, site).await.unwrap() });

    let app = common::spawn().await; // tests allow private targets
    let owner = app.setup().await;
    let (st, r) = app.get(&owner, &format!("/unfurl?url={base}/old")).await;
    assert_eq!(st, 200, "{r}");
    assert_eq!(r["title"], "Quarterly results");
    assert_eq!(r["description"], "Revenue up 12%");
    let (_, r) = app.get(&owner, &format!("/unfurl?url={base}/file")).await;
    assert!(r["title"].is_null() && r["error"].is_string());
    assert_eq!(app.get(&owner, "/unfurl?url=file:///etc/passwd").await.0, 400);
    assert_ne!(app.get(&common::client(), &format!("/unfurl?url={base}/post")).await.0, 200, "signed-in only");

    // with the default (no private targets) the local site is refused, even when webhooks may
    // reach private addresses, and the reason isn't disclosed
    let strict = common::spawn_with(|c| {
        c.unfurl_allow_private = false;
        c.webhook_allow_private = true;
    })
    .await;
    let o = strict.setup().await;
    let (_, r) = strict.get(&o, &format!("/unfurl?url={base}/post")).await;
    assert!(r["title"].is_null() && r["error"] == "preview unavailable", "{r}");
}

#[tokio::test(flavor = "multi_thread")]
async fn issue_links_from_jira_github_and_gitlab() {
    use axum::http::HeaderMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    static JIRA_CALLS: AtomicUsize = AtomicUsize::new(0);
    // one fake server plays an internal Jira, a GitHub Enterprise Server and a self-hosted GitLab;
    // each answers only with the credentials configured for it
    let auth = |h: &HeaderMap, name: &str, want: &str| h.get(name).and_then(|v| v.to_str().ok()) == Some(want);
    let site = axum::Router::new()
        .route(
            "/rest/api/2/issue/{key}",
            axum::routing::get(move |h: HeaderMap, axum::extract::Path(key): axum::extract::Path<String>| async move {
                JIRA_CALLS.fetch_add(1, Ordering::SeqCst);
                if !auth(&h, "authorization", "Bearer jira-pat") {
                    return (axum::http::StatusCode::UNAUTHORIZED, axum::Json(json!({}))).into_response();
                }
                axum::Json(json!({"key": key, "fields": {"summary": "Rotate the  certificates", "status": {"name": "In Review", "statusCategory": {"key": "indeterminate"}}, "issuetype": {"name": "Task"}}})).into_response()
            }),
        )
        .route(
            "/rest/api/2/search",
            axum::routing::get(move |h: HeaderMap, axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
                if !auth(&h, "authorization", "Bearer jira-pat") {
                    return (axum::http::StatusCode::UNAUTHORIZED, axum::Json(json!({}))).into_response();
                }
                // the macro's columns arrive as Jira fields
                assert_eq!(q.get("fields").map(String::as_str), Some("summary,issuetype,assignee,status,duedate"));
                assert_eq!(q.get("maxResults").map(String::as_str), Some("2"));
                axum::Json(json!({"total": 3, "issues": [
                    {"key": "OR-1", "fields": {"summary": "Push change", "issuetype": {"name": "Story"}, "assignee": {"displayName": "Ada Admin"}, "status": {"name": "Done", "statusCategory": {"key": "done"}}, "duedate": "2026-12-01"}},
                    {"key": "OR-2", "fields": {"summary": "Pull change", "issuetype": {"name": "Bug"}, "assignee": null, "status": {"name": "In Progress", "statusCategory": {"key": "indeterminate"}}, "duedate": null}}
                ]}))
                .into_response()
            }),
        )
        .route(
            "/api/v3/repos/acme/web/issues/7",
            axum::routing::get(move |h: HeaderMap| async move {
                if !auth(&h, "authorization", "Bearer gh-token") {
                    return axum::http::StatusCode::NOT_FOUND.into_response();
                }
                axum::Json(json!({"title": "Dark mode", "state": "closed", "pull_request": {"merged_at": "2026-11-01T10:00:00Z"}})).into_response()
            }),
        )
        .route(
            "/api/v4/projects/{id}/issues/3",
            axum::routing::get(move |h: HeaderMap, axum::extract::Path(id): axum::extract::Path<String>| async move {
                if !auth(&h, "private-token", "gl-token") || id != "ops/infra" {
                    return axum::http::StatusCode::NOT_FOUND.into_response();
                }
                axum::Json(json!({"title": "Upgrade runners", "state": "opened"})).into_response()
            }),
        );
    use axum::response::IntoResponse;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, site).await.unwrap() });

    // previews of private addresses are off: the configured trackers still work
    let b = base.clone();
    let app = common::spawn_with(move |c| {
        c.unfurl_allow_private = false;
        c.jira_url = Some(format!("{b}/"));
        c.jira_token = Some("jira-pat".into());
        c.github_url = b.clone();
        c.github_token = Some("gh-token".into());
        c.gitlab_url = b.clone();
        c.gitlab_token = Some("gl-token".into());
    })
    .await;
    let owner = app.setup().await;
    let (st, r) = app.get(&owner, "/unfurl/issue?ref=OPS-42").await;
    assert_eq!(st, 200, "{r}");
    assert_eq!(
        (r["tracker"].as_str(), r["title"].as_str(), r["status"].as_str(), r["color"].as_str(), r["kind"].as_str()),
        (Some("jira"), Some("Rotate the certificates"), Some("In Review"), Some("blue"), Some("Task"))
    );
    assert_eq!(r["url"], format!("{base}/browse/OPS-42"));
    // cached: the second look doesn't ask Jira again
    app.get(&owner, &format!("/unfurl/issue?ref={base}/browse/OPS-42")).await;
    assert_eq!(JIRA_CALLS.load(Ordering::SeqCst), 1);

    let (_, r) = app.get(&owner, &format!("/unfurl/issue?ref={base}/acme/web/pull/7")).await;
    assert_eq!((r["key"].as_str(), r["status"].as_str(), r["color"].as_str()), (Some("acme/web#7"), Some("Merged"), Some("purple")), "{r}");
    let (_, r) = app.get(&owner, &format!("/unfurl/issue?ref={base}/ops/infra/-/issues/3")).await;
    assert_eq!((r["key"].as_str(), r["title"].as_str(), r["status"].as_str()), (Some("ops/infra#3"), Some("Upgrade runners"), Some("Open")), "{r}");
    assert_eq!(r["url"], format!("{base}/ops/infra/-/issues/3"));

    // a JQL query (Confluence's Jira issues macro) with its columns
    let jql = "project = \"OR\" AND resolution = Unresolved ORDER BY priority DESC";
    let url = format!("/unfurl/jira-search?jql={}&columns=key,summary,type,assignee,status,due&max=2", urlencode(jql));
    let (st, r) = app.get(&owner, &url).await;
    assert_eq!(st, 200, "{r}");
    assert_eq!(r["columns"], json!(["key", "summary", "type", "assignee", "status", "due"]));
    assert_eq!(r["issues"][0]["cells"], json!({"summary": "Push change", "type": "Story", "assignee": "Ada Admin", "status": "Done", "due": "2026-12-01"}));
    assert_eq!((r["issues"][0]["statusColor"].as_str(), r["issues"][1]["statusColor"].as_str()), (Some("green"), Some("blue")));
    assert_eq!(r["issues"][1]["url"], format!("{base}/browse/OR-2"));
    assert_eq!(r["more"], true, "3 found, 2 shown");
    assert!(r["searchUrl"].as_str().unwrap().starts_with(&format!("{base}/issues/?jql=project")));
    assert_eq!(app.get(&owner, "/unfurl/jira-search?jql=").await.0, 400);

    // a tracker that doesn't know the issue: the key alone, without the reason
    let (st, r) = app.get(&owner, &format!("/unfurl/issue?ref={base}/ops/infra/-/issues/4")).await;
    assert_eq!((st, r["title"].clone(), r["error"].as_str()), (200, Value::Null, Some("issue unavailable")));
    // anything else isn't an issue address
    assert_eq!(app.get(&owner, "/unfurl/issue?ref=https://example.com/a/b/issues/1").await.0, 400);
    assert_eq!(app.get(&owner, "/unfurl/issue?ref=ops-42").await.0, 400);
    // guests and visitors can't look issues up (the tokens see more than they may)
    let (guest, _) = app.user(&owner, "gus@acme.test", "guest").await;
    assert_eq!(app.get(&guest, "/unfurl/issue?ref=OPS-42").await.0, 403);
    assert_eq!(app.get(&guest, &url).await.0, 403);
    assert_ne!(app.get(&common::client(), "/unfurl/issue?ref=OPS-42").await.0, 200);

    // without Jira configured a key stays a key
    let plain = common::spawn().await;
    let o = plain.setup().await;
    let (st, r) = plain.get(&o, "/unfurl/issue?ref=OPS-42").await;
    assert_eq!((st, r["key"].as_str(), r["url"].clone(), r["error"].as_str()), (200, Some("OPS-42"), Value::Null, Some("Jira isn't connected")));
    let (st, r) = plain.get(&o, "/unfurl/jira-search?jql=project%20%3D%20OR").await;
    assert_eq!((st, r["error"].as_str(), r["issues"].as_array().map(Vec::len)), (200, Some("Jira isn't connected"), Some(0)));
}

#[tokio::test]
async fn announcement_banner() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (member, _) = app.user(&owner, "ann@acme.test", "member").await;
    assert_eq!(app.get(&member, "/announcement").await.1, Value::Null);

    let (st, a) = app.put(&owner, "/admin/announcement", json!({"text": "  Read-only on Saturday,\n see https://status.acme.test ", "level": "warning"})).await;
    assert_eq!(st, 200, "{a}");
    assert_eq!(a["text"], "Read-only on Saturday, see https://status.acme.test");
    let (_, seen) = app.get(&member, "/announcement").await;
    assert_eq!(seen, a, "everyone sees it");

    assert_eq!(app.put(&member, "/admin/announcement", json!({"text": "hi"})).await.0, 403, "admins only");
    assert_eq!(app.put(&owner, "/admin/announcement", json!({"text": "x", "level": "party"})).await.0, 400);
    assert_eq!(app.put(&owner, "/admin/announcement", json!({"text": "y".repeat(501)})).await.0, 400);
    assert_ne!(app.get(&common::client(), "/announcement").await.0, 200, "signed-in only");

    // a new text gets a new id (dismissals reset), an empty one removes it
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    let (_, b) = app.put(&owner, "/admin/announcement", json!({"text": "Back to normal"})).await;
    assert_eq!(b["level"], "info");
    assert_ne!(b["id"], a["id"]);
    assert_eq!(app.put(&owner, "/admin/announcement", json!({"text": ""})).await.1, Value::Null);
    assert_eq!(app.get(&member, "/announcement").await.1, Value::Null);
}

#[tokio::test(flavor = "multi_thread")]
async fn feature_switches() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (member, _) = app.user(&owner, "fs@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "FS", "name": "Switches", "defaultRole": "editor"})).await;
    let (_, page) = app.post(&owner, "/pages", json!({"spaceKey": "FS", "title": "Plan", "markdown": "Ship it"})).await;
    let export = format!("/pages/{}/export?format=md", page["id"].as_str().unwrap());

    let (_, f) = app.get(&member, "/features").await;
    assert_eq!(
        f,
        json!({"publicLinks": true, "exports": true, "ai": false, "personalSpaces": true, "memberSpaceCreation": true, "viewerList": false, "drawioUrl": "https://embed.diagrams.net", "maxFileMb": 512, "newSpaceRole": "editor"}),
        "on by default (the viewer list off); ai needs a key"
    );
    assert_eq!(app.get(&member, &export).await.0, 200);
    // exports are in the audit log
    let (_, audit) = app.get(&owner, "/admin/audit").await;
    let ev = audit.as_array().unwrap().iter().find(|e| e["action"] == "page.exported").cloned().unwrap_or_else(|| panic!("{audit}"));
    assert_eq!(ev["actorName"], "fs");
    assert_eq!(ev["data"]["format"], "md");

    assert_eq!(app.put(&member, "/admin/settings", json!({"exports": false})).await.0, 403);
    assert_eq!(app.put(&owner, "/admin/settings", json!({"export": false})).await.0, 400, "unknown switch");
    // an export started before the switch
    let (st, job) = app.post(&member, "/spaces/FS/export", json!({"format": "markdown"})).await;
    assert_eq!(st, 202, "{job}");
    let job = job["jobId"].as_str().unwrap().to_string();
    app.eventually(|| async { (app.get(&member, &format!("/jobs/{job}")).await.1["status"] == "succeeded").then_some(()) }).await;
    let (st, s) = app.put(&owner, "/admin/settings", json!({"exports": false, "personalSpaces": false})).await;
    assert_eq!(st, 200, "{s}");
    assert_eq!(
        s,
        json!({"publicLinks": true, "exports": false, "ai": true, "personalSpaces": false, "memberSpaceCreation": true, "trashRetentionDays": 0, "viewerList": false, "requireTwoFactor": "off", "ssoOnly": false, "drawioUrl": "https://embed.diagrams.net",
            "attachments": {"maxFileMb": 512, "blockedTypes": [], "allowedTypes": [], "spaceQuotaMb": 0, "workspaceQuotaMb": 0},
            "serverMaxUploadMb": 512, "attachmentStorageBytes": 0, "newSpaces": {"defaultRole": "editor", "grants": []}})
    );

    // ... can't be downloaded after it; members can't export any more, admins still can
    assert_eq!(app.get(&member, &format!("/jobs/{job}/download")).await.0, 400);
    assert_eq!(app.get(&member, &export).await.0, 400);
    assert_eq!(app.post(&member, "/spaces/FS/export", json!({"format": "markdown"})).await.0, 400);
    assert_eq!(app.get(&owner, &export).await.0, 200);
    assert_eq!(app.get(&member, "/features").await.1["exports"], false);
    assert_eq!(app.get(&owner, "/features").await.1["exports"], true);
    // no new personal spaces
    assert_eq!(app.post(&member, "/me/space", json!({})).await.0, 400);

    app.put(&owner, "/admin/settings", json!({"exports": true, "personalSpaces": true})).await;
    assert_eq!(app.get(&member, &export).await.0, 200);
    assert_eq!(app.post(&member, "/me/space", json!({})).await.0, 201);
}

#[tokio::test]
async fn space_categories() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "CAT", "name": "Platform team"})).await;
    let (st, s) = app.patch(&owner, "/spaces/CAT", json!({"category": "  Teams "})).await;
    assert_eq!(st, 200, "{s}");
    assert_eq!(s["category"], "Teams");
    let (_, list) = app.get(&owner, "/spaces").await;
    assert_eq!(list.as_array().unwrap().iter().find(|s| s["key"] == "CAT").unwrap()["category"], "Teams");
    assert_eq!(app.patch(&owner, "/spaces/CAT", json!({"category": "x".repeat(61)})).await.0, 400);
    // other updates leave it alone; "" removes it
    assert_eq!(app.patch(&owner, "/spaces/CAT", json!({"name": "Platform"})).await.1["category"], "Teams");
    assert!(app.patch(&owner, "/spaces/CAT", json!({"category": ""})).await.1["category"].is_null());
}

#[tokio::test]
async fn workspace_name_and_logo() {
    use base64::Engine;

    let static_dir = tempfile::tempdir().unwrap();
    std::fs::write(static_dir.path().join("index.html"), include_bytes!("../../../web/index.html")).unwrap();
    let app = common::spawn_with(|config| config.static_dir = static_dir.path().into()).await;
    let owner = app.setup().await;
    let (member, _) = app.user(&owner, "wl@acme.test", "member").await;
    assert_eq!(app.put(&member, "/admin/workspace", json!({"name": "Hijack"})).await.0, 403);
    assert_eq!(app.put(&owner, "/admin/workspace", json!({"name": "  "})).await.0, 400);
    assert_eq!(app.put(&owner, "/admin/workspace", json!({"name": " Acme  Corp "})).await.1["name"], "Acme Corp");
    let (_, me) = app.get(&member, "/me").await;
    assert_eq!(me["workspace"]["name"], "Acme Corp");
    assert!(me["workspace"]["logoVersion"].is_null());
    assert_eq!(app.get(&common::client(), "/workspace/logo").await.0, 404);

    let upload = |c: &reqwest::Client, bytes: Vec<u8>, name: &str| {
        let form = reqwest::multipart::Form::new().part("file", reqwest::multipart::Part::bytes(bytes).file_name(name.to_string()));
        c.post(app.url("/admin/workspace/logo")).multipart(form).send()
    };
    let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR fake but typed".to_vec();
    let svg = b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>".to_vec();
    assert_eq!(upload(&member, png.clone(), "logo.png").await.unwrap().status(), 403);
    assert_eq!(upload(&owner, svg, "logo.svg").await.unwrap().status(), 400, "no SVG");
    assert_eq!(upload(&owner, png.clone(), "logo.png").await.unwrap().status(), 200);
    let (_, me) = app.get(&member, "/me").await;
    assert!(me["workspace"]["logoVersion"].is_string());
    // public, typed and not sniffable
    let r = common::client().get(app.url("/workspace/logo")).send().await.unwrap();
    assert_eq!(r.status(), 200);
    assert_eq!(r.headers()["content-type"], "image/png");
    assert_eq!(r.headers()["x-content-type-options"], "nosniff");
    assert_eq!(r.bytes().await.unwrap().to_vec(), png);

    // The existing API address still redirects to the versioned resource.
    let no_redirect = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap();
    let favicon = |path: &str| no_redirect.get(app.url(path)).send();
    let r = favicon("/workspace/favicon").await.unwrap();
    assert_eq!(r.status(), 307);
    let versioned = r.headers()["location"].to_str().unwrap().to_string();
    assert_eq!(versioned, format!("/api/workspace/favicon?v={}", me["workspace"]["logoVersion"].as_str().unwrap()));
    // a logo that doesn't decode falls back to the built-in mark
    assert_eq!(favicon(&versioned["/api".len()..]).await.unwrap().headers()["location"], "/favicon.svg");
    let browser_icon = |query: &str| no_redirect.get(format!("{}/favicon.png{query}", app.base)).send();
    assert_eq!(browser_icon("").await.unwrap().headers()["location"], "/favicon.svg");
    let r = no_redirect.get(format!("{}/favicon.svg", app.base)).send().await.unwrap().error_for_status().unwrap();
    assert_eq!(r.text().await.unwrap(), include_str!("../assets/default-favicon.svg"));
    // a real (wide) logo becomes a centred 64×64 PNG
    let mut wide = std::io::Cursor::new(Vec::new());
    image::RgbaImage::from_pixel(200, 100, image::Rgba([255, 0, 0, 255])).write_to(&mut wide, image::ImageFormat::Png).unwrap();
    assert_eq!(upload(&owner, wide.into_inner(), "logo.png").await.unwrap().status(), 200);
    let (_, me) = app.get(&member, "/me").await;
    let r = favicon(&format!("/workspace/favicon?v={}", me["workspace"]["logoVersion"].as_str().unwrap())).await.unwrap();
    assert_eq!((r.status().as_u16(), r.headers()["content-type"].to_str().unwrap()), (200, "image/png"));
    let icon = image::load_from_memory(&r.bytes().await.unwrap()).unwrap().into_rgba8();
    assert_eq!(icon.dimensions(), (64, 64));
    assert_eq!(icon.get_pixel(32, 2)[3], 0, "transparent padding above");
    assert_eq!(icon.get_pixel(32, 32).0, [255, 0, 0, 255]);

    // The HTML's icon loads directly for a fresh, signed-out browser.
    let r = browser_icon("").await.unwrap();
    assert_eq!(r.status(), 200);
    assert_eq!(r.headers()["content-type"], "image/png");
    assert_eq!(r.headers()["cache-control"], "private, no-cache");
    assert_eq!(image::load_from_memory(&r.bytes().await.unwrap()).unwrap().into_rgba8(), icon);
    let r = browser_icon(&format!("?v={}", me["workspace"]["logoVersion"].as_str().unwrap())).await.unwrap();
    assert_eq!(r.status(), 200);
    assert_eq!(r.headers()["cache-control"], "private, max-age=86400");

    let svg_url = format!("/favicon.svg?v={}", me["workspace"]["logoVersion"].as_str().unwrap());
    let svg = no_redirect.get(format!("{}{svg_url}", app.base)).send().await.unwrap().error_for_status().unwrap();
    assert_eq!(svg.status(), 200);
    assert_eq!(svg.headers()["content-type"], "image/svg+xml");
    assert_eq!(svg.headers()["x-content-type-options"], "nosniff");
    let svg = svg.text().await.unwrap();
    let unversioned = no_redirect.get(format!("{}/favicon.svg", app.base)).send().await.unwrap().error_for_status().unwrap();
    assert_eq!(unversioned.headers()["cache-control"], "private, no-cache");
    // revalidation answers 304 instead of rendering again
    let etag = unversioned.headers()["etag"].to_str().unwrap().to_string();
    assert_eq!(unversioned.text().await.unwrap(), svg);
    for path in ["/favicon.svg", "/favicon.png", "/favicon.ico"] {
        let r = no_redirect.get(format!("{}{path}", app.base)).header("if-none-match", &etag).send().await.unwrap();
        assert_eq!(r.status(), 304, "{path}");
    }
    let ico = no_redirect.get(format!("{}/favicon.ico", app.base)).send().await.unwrap().error_for_status().unwrap();
    assert_eq!(ico.headers()["content-type"], "image/x-icon");
    assert_eq!(image::load_from_memory(&ico.bytes().await.unwrap()).unwrap().into_rgba8(), icon);
    // iOS gets a larger, opaque icon
    for path in ["/apple-touch-icon.png", "/apple-touch-icon-precomposed.png"] {
        let r = no_redirect.get(format!("{}{path}", app.base)).send().await.unwrap().error_for_status().unwrap();
        assert_eq!(r.headers()["content-type"], "image/png");
        let touch = image::load_from_memory(&r.bytes().await.unwrap()).unwrap().into_rgba8();
        assert_eq!(touch.dimensions(), (180, 180));
        assert_eq!(touch.get_pixel(90, 2).0, [255, 255, 255, 255], "white padding in {path}");
        assert_eq!(touch.get_pixel(90, 90).0, [255, 0, 0, 255]);
    }
    let encoded = svg.split_once("data:image/png;base64,").unwrap().1.split('"').next().unwrap();
    assert_eq!(base64::engine::general_purpose::STANDARD.decode(encoded).unwrap(), r.bytes().await.unwrap().as_ref());
    let png_url = format!("/favicon.png?v={}", me["workspace"]["logoVersion"].as_str().unwrap());
    let png_link = format!(r#"<link rel="icon" href="{png_url}" type="image/png" sizes="64x64" />"#);
    let svg_link = format!(r#"<link rel="icon" href="{svg_url}" type="image/svg+xml" sizes="any" />"#);
    for path in ["/", "/index.html", "/login", "/login?next=%2F", "/pages/example"] {
        let r = no_redirect.get(format!("{}{path}", app.base)).send().await.unwrap().error_for_status().unwrap();
        assert_eq!(r.headers()["cache-control"], "no-store");
        let html = r.text().await.unwrap();
        let touch_link =
            format!(r#"<link rel="apple-touch-icon" href="/apple-touch-icon.png?v={}" sizes="180x180" />"#, me["workspace"]["logoVersion"].as_str().unwrap());
        assert!(html.contains(&touch_link), "missing touch icon in {path}");
        let png = html.find(&png_link).unwrap_or_else(|| panic!("missing PNG fallback in {path}"));
        let svg = html.find(&svg_link).unwrap_or_else(|| panic!("missing SVG favicon in {path}"));
        assert!(png < svg, "SVG should be declared last in {path}");
    }

    assert_eq!(app.delete(&owner, "/admin/workspace/logo").await, 204);
    assert_eq!(app.get(&common::client(), "/workspace/logo").await.0, 404);
    assert_eq!(favicon("/workspace/favicon").await.unwrap().headers()["location"], "/favicon.svg");
    assert_eq!(browser_icon("").await.unwrap().headers()["location"], "/favicon.svg");
    let html = no_redirect.get(&app.base).send().await.unwrap().error_for_status().unwrap().text().await.unwrap();
    assert!(html.contains(r#"<link rel="icon" href="/favicon.png" type="image/png" sizes="64x64" />"#));
    assert!(html.contains(r#"<link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any" />"#));
    assert!(html.contains(r#"<link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180" />"#));
    let fallback = no_redirect.get(format!("{}{svg_url}", app.base)).send().await.unwrap().error_for_status().unwrap();
    assert_eq!(fallback.headers()["x-content-type-options"], "nosniff");
    assert_eq!(fallback.text().await.unwrap(), include_str!("../assets/default-favicon.svg"));
    // the built-in mark, rasterised where SVG can't be used
    let ico = no_redirect.get(format!("{}/favicon.ico", app.base)).send().await.unwrap().error_for_status().unwrap();
    let ico = image::load_from_memory(&ico.bytes().await.unwrap()).unwrap().into_rgba8();
    assert_eq!(ico.dimensions(), (64, 64));
    assert!(ico.pixels().any(|p| p[3] > 0), "the ICO shows the mark");
    let touch = no_redirect.get(format!("{}/apple-touch-icon.png", app.base)).send().await.unwrap().error_for_status().unwrap();
    let touch = image::load_from_memory(&touch.bytes().await.unwrap()).unwrap().into_rgba8();
    assert_eq!(touch.dimensions(), (180, 180));
    assert!(touch.pixels().all(|p| p[3] == 255), "the touch icon is opaque");
}

#[tokio::test]
async fn activity_feed() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (member, _) = app.user(&owner, "act@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "ACT", "name": "Activity", "defaultRole": "editor"})).await;
    let (_, a) = app.post(&owner, "/pages", json!({"spaceKey": "ACT", "title": "Roadmap", "markdown": "v1"})).await;
    let a = a["id"].as_str().unwrap().to_string();
    for text in ["v2", "v3"] {
        assert_eq!(app.put(&owner, &format!("/pages/{a}/content"), json!({"markdown": text})).await.0, 200);
    }
    let (st, c) = app.post(&member, &format!("/pages/{a}/comments"), json!({"text": "Looks good to me"})).await;
    assert_eq!(st, 201, "{c}");
    let (_, secret) = app.post(&owner, "/pages", json!({"spaceKey": "ACT", "title": "Salaries", "markdown": "x"})).await;
    let (_, me) = app.get(&owner, "/me").await;
    let owner_id = me["user"]["id"].as_str().unwrap();
    app.put(
        &owner,
        &format!("/pages/{}/restrictions", secret["id"].as_str().unwrap()),
        json!({"restrictions": [{"kind": "view", "subjectType": "user", "subjectId": owner_id}]}),
    )
    .await;

    let (st, feed) = app.get(&member, "/activity").await;
    assert_eq!(st, 200, "{feed}");
    let kinds: Vec<(String, String, i64)> = feed
        .as_array()
        .unwrap()
        .iter()
        .map(|e| (e["kind"].as_str().unwrap().into(), e["pageTitle"].as_str().unwrap().into(), e["count"].as_i64().unwrap()))
        .collect();
    assert_eq!(
        kinds,
        vec![
            ("commented".into(), "Roadmap".into(), 1),
            ("edited".into(), "Roadmap".into(), 2),
            ("created".into(), "Roadmap".into(), 1),
            ("created".into(), "Activity".into(), 1), // the space's home page
        ],
        "two edits folded, restricted page hidden"
    );
    assert_eq!(feed[0]["detail"], "Looks good to me");
    // watching: nothing until the member watches the page
    assert_eq!(app.get(&member, "/activity?scope=watching").await.1, json!([]));
    app.put(&member, &format!("/pages/{a}/watch"), json!({})).await;
    assert_eq!(app.get(&member, "/activity?scope=watching").await.1.as_array().unwrap().len(), 3);
    assert_ne!(app.get(&common::client(), "/activity").await.0, 200);

    // following people: what they did, on pages the follower can see
    let (_, mm) = app.get(&member, "/me").await;
    let member_id = mm["user"]["id"].as_str().unwrap().to_string();
    assert_eq!(app.get(&owner, "/activity?scope=following").await.1, json!([]));
    assert_eq!(app.put(&member, &format!("/people/{member_id}/follow"), json!({})).await.0, 400, "not yourself");
    assert_eq!(app.put(&member, &format!("/people/{}/follow", uuid::Uuid::new_v4()), json!({})).await.0, 404);
    assert_eq!(app.put(&member, &format!("/people/{owner_id}/follow"), json!({})).await.0, 204);
    assert_eq!(app.put(&member, &format!("/people/{owner_id}/follow"), json!({})).await.0, 204, "idempotent");
    let (_, prof) = app.get(&member, &format!("/people/{owner_id}")).await;
    assert_eq!((prof["following"].as_bool(), prof["followers"].as_i64()), (Some(true), Some(1)));
    assert_eq!(app.get(&owner, &format!("/people/{owner_id}")).await.1["following"], false);
    let (_, list) = app.get(&member, "/me/following").await;
    assert_eq!(list.as_array().unwrap().iter().map(|p| p["name"].as_str().unwrap()).collect::<Vec<_>>(), vec!["Owner"]);
    let (_, feed) = app.get(&member, "/activity?scope=following").await;
    let feed = feed.as_array().unwrap();
    assert_eq!(feed.len(), 3, "the owner's edits and pages, not the member's comment nor the restricted page: {feed:?}");
    assert!(feed.iter().all(|e| e["actorId"] == owner_id && e["pageTitle"] != "Salaries"));
    assert_eq!(app.delete(&member, &format!("/people/{owner_id}/follow")).await, 204);
    assert_eq!(app.get(&member, "/activity?scope=following").await.1, json!([]));
}

#[tokio::test]
async fn links_in_the_page_tree() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "LNK", "name": "Links"})).await;
    let (st, r) = app.post(&owner, "/pages", json!({"spaceKey": "LNK", "kind": "link", "url": "https://www.example.com/status"})).await;
    assert_eq!(st, 201, "{r}");
    let id = r["id"].as_str().unwrap();
    assert_eq!(app.post(&owner, "/pages", json!({"spaceKey": "LNK", "kind": "link", "url": "javascript:alert(1)"})).await.0, 400);
    assert_eq!(app.post(&owner, "/pages", json!({"spaceKey": "LNK", "kind": "link"})).await.0, 400);
    let (_, tree) = app.get(&owner, "/spaces/LNK/tree").await;
    let item = tree["nodes"].as_array().or(tree.as_array()).unwrap().iter().find(|n| n["id"] == id).cloned().unwrap_or_else(|| panic!("{tree}"));
    assert_eq!(item["kind"], "link");
    assert_eq!(item["title"], "example.com", "named after the site");
    assert_eq!(item["url"], "https://www.example.com/status");
    let (_, page) = app.get(&owner, &format!("/pages/{id}")).await;
    assert_eq!(page["content"]["content"][0]["type"], "embed", "the page shows a link preview");
}

/// Who viewed a page: off until an admin turns it on, then for the page's editors only.
#[tokio::test(flavor = "multi_thread")]
async fn page_viewer_list() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (reader, _) = app.user(&owner, "reader@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "VW", "name": "Views", "defaultRole": "viewer"})).await;
    let (_, page) = app.post(&owner, "/pages", json!({"spaceKey": "VW", "title": "Holiday policy"})).await;
    let id = page["id"].as_str().unwrap().to_string();
    app.get(&reader, &format!("/pages/{id}")).await;
    app.get(&reader, &format!("/pages/{id}")).await;
    app.get(&owner, &format!("/pages/{id}")).await;
    assert_eq!(app.get(&owner, &format!("/pages/{id}/viewers")).await.0, 403, "off by default");
    let (_, f) = app.get(&owner, "/features").await;
    assert_eq!(f["viewerList"], false);
    let (st, s) = app.put(&owner, "/admin/settings", json!({"viewerList": true})).await;
    assert_eq!((st, &s["viewerList"]), (200, &json!(true)));
    let (st, list) = app.get(&owner, &format!("/pages/{id}/viewers")).await;
    assert_eq!(st, 200, "{list}");
    let rows: Vec<(String, i64)> = list.as_array().unwrap().iter().map(|r| (r["name"].as_str().unwrap().to_string(), r["views"].as_i64().unwrap())).collect();
    assert!(rows.contains(&("reader".to_string(), 2)), "{list}");
    assert_eq!(rows.len(), 2);
    assert_eq!(app.get(&reader, &format!("/pages/{id}/viewers")).await.0, 403, "readers don't see who else read it");
}

/// Unpublished drafts: only the creator sees them (and what's below), space admins included;
/// nobody is notified until they're published.
#[tokio::test(flavor = "multi_thread")]
async fn unpublished_drafts() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (_, me) = app.get(&owner, "/me").await;
    let owner_id = me["user"]["id"].as_str().unwrap().to_string();
    let (writer, _) = app.user(&owner, "writer@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "DRF", "name": "Drafts", "defaultRole": "editor"})).await;
    let content = json!({"type": "doc", "content": [{"type": "paragraph", "content": [
        {"type": "text", "text": "zephyrine plan for "}, {"type": "mention", "attrs": {"id": owner_id, "label": "Owner"}}]}]});
    let (st, d) = app.post(&writer, "/pages", json!({"spaceKey": "DRF", "title": "Reorg proposal", "content": content, "draft": true})).await;
    assert_eq!(st, 201, "{d}");
    let draft = d["id"].as_str().unwrap().to_string();
    let (_, child) = app.post(&writer, "/pages", json!({"spaceKey": "DRF", "title": "Reorg appendix", "parentId": draft})).await;
    let child = child["id"].as_str().unwrap().to_string();

    // the writer sees it, marked as a draft
    let (_, p) = app.get(&writer, &format!("/pages/{draft}")).await;
    assert_eq!(p["draft"], true);
    let (_, tree) = app.get(&writer, "/spaces/DRF/tree").await;
    let mine: Vec<(String, bool)> = tree["nodes"].as_array().unwrap().iter().map(|n| (n["title"].as_str().unwrap().to_string(), n["draft"] == true)).collect();
    assert!(mine.contains(&("Reorg proposal".into(), true)) && mine.contains(&("Reorg appendix".into(), false)), "{tree}");
    let (_, drafts) = app.get(&writer, "/me/drafts").await;
    assert_eq!(drafts.as_array().unwrap().len(), 1);

    // nobody else does, not even the workspace owner; no notification yet
    for id in [&draft, &child] {
        assert_eq!(app.get(&owner, &format!("/pages/{id}")).await.0, 404);
    }
    let (_, tree) = app.get(&owner, "/spaces/DRF/tree").await;
    assert!(!tree.to_string().contains("Reorg"), "{tree}");
    app.eventually(|| async { (app.get(&writer, "/search?q=zephyrine").await.1.as_array().map(Vec::len) == Some(1)).then_some(()) }).await;
    let (_, hits) = app.get(&owner, "/search?q=zephyrine").await;
    assert_eq!(hits, json!([]), "not in anyone else's search");
    let mentions: i64 = sqlx::query_scalar("SELECT count(*) FROM notifications WHERE kind = 'page_mention'").fetch_one(&app.state.db).await.unwrap();
    assert_eq!(mentions, 0);
    assert_eq!(app.post(&owner, &format!("/pages/{draft}/publish"), json!({})).await.0, 404, "only its creator can publish it");

    // public links: a draft can't be shared, and a shared page's sub-pages skip drafts
    assert_eq!(app.post(&writer, &format!("/pages/{draft}/share-links"), json!({})).await.0, 400);
    let (_, parent) = app.post(&writer, "/pages", json!({"spaceKey": "DRF", "title": "Team page"})).await;
    let parent = parent["id"].as_str().unwrap().to_string();
    let (_, hidden) = app.post(&writer, "/pages", json!({"spaceKey": "DRF", "title": "Salary bands", "parentId": parent, "draft": true})).await;
    let hidden = hidden["id"].as_str().unwrap().to_string();
    let (st, link) = app.post(&writer, &format!("/pages/{parent}/share-links"), json!({"includeChildren": true})).await;
    assert_eq!(st, 201, "{link}");
    let token = link["token"].as_str().unwrap();
    let anon = reqwest::Client::new();
    assert_eq!(anon.get(app.url(&format!("/public/{token}/pages/{hidden}"))).send().await.unwrap().status(), 404);
    let shared = anon.get(app.url(&format!("/public/{token}"))).send().await.unwrap().text().await.unwrap();
    assert!(!shared.contains("Salary bands"), "{shared}");

    // published: everyone sees it and what's below, and the mention arrives
    assert_eq!(app.post(&writer, &format!("/pages/{draft}/publish"), json!({})).await.0, 204);
    assert_eq!(app.get(&owner, &format!("/pages/{draft}")).await.0, 200);
    assert_eq!(app.get(&owner, &format!("/pages/{child}")).await.0, 200);
    let mentions: i64 = sqlx::query_scalar("SELECT count(*) FROM notifications WHERE kind = 'page_mention'").fetch_one(&app.state.db).await.unwrap();
    assert_eq!(mentions, 1);
    let (_, versions) = app.get(&writer, &format!("/pages/{draft}/versions")).await;
    assert!(versions.to_string().contains("Published"), "{versions}");
    let (_, drafts) = app.get(&writer, "/me/drafts").await;
    let titles: Vec<&str> = drafts.as_array().unwrap().iter().map(|d| d["title"].as_str().unwrap()).collect();
    assert_eq!(titles, ["Salary bands"], "only the other draft is left");
    assert_eq!(app.post(&writer, &format!("/pages/{draft}/publish"), json!({})).await.0, 400, "already published");
}

/// Template previews; a space's templates are only for people who can see the space.
#[tokio::test(flavor = "multi_thread")]
async fn template_preview_and_space_templates() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (outsider, _) = app.user(&owner, "out@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "SEC", "name": "Secret", "defaultRole": "none"})).await;
    app.post(&outsider, "/spaces", json!({"key": "OPEN", "name": "Open"})).await;
    let (_, p) = app.post(&owner, "/pages", json!({"spaceKey": "SEC", "title": "Merger checklist", "markdown": "# Merger\n\nconfidential-term-sheet"})).await;
    let (st, t) = app.post(&owner, "/templates", json!({"name": "Merger checklist", "pageId": p["id"], "spaceKey": "SEC"})).await;
    assert_eq!(st, 201, "{t}");
    let tid = t["id"].as_str().unwrap().to_string();

    let (st, pv) = app.get(&owner, &format!("/templates/{tid}/preview")).await;
    assert_eq!(st, 200, "{pv}");
    assert!(pv["html"].as_str().unwrap().contains("confidential-term-sheet"));
    let (_, builtin) = app.get(&outsider, "/templates/builtin:meeting-notes/preview").await;
    assert!(builtin["html"].as_str().unwrap_or_default().contains("<h2"), "{builtin}");

    // the outsider can't list, preview or use it
    let (_, list) = app.get(&outsider, "/templates?spaceKey=SEC").await;
    assert!(!list.to_string().contains("Merger"), "{list}");
    assert_eq!(app.get(&outsider, &format!("/templates/{tid}/preview")).await.0, 404);
    let (st, _) = app.post(&outsider, "/pages", json!({"spaceKey": "OPEN", "title": "Copy", "templateId": tid})).await;
    assert_eq!(st, 404, "a template from a space you can't see");
}

/// Editing a page means watching it, unless you stopped watching it on purpose.
#[tokio::test(flavor = "multi_thread")]
async fn editors_watch_what_they_edit() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (editor, _) = app.user(&owner, "ed@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "AW", "name": "Auto watch", "defaultRole": "editor"})).await;
    let (_, page) = app.post(&owner, "/pages", json!({"spaceKey": "AW", "title": "Runbook", "markdown": "v1"})).await;
    let id = page["id"].as_str().unwrap().to_string();
    let watching = |c: &reqwest::Client| {
        let (app, c, id) = (&app, c.clone(), id.clone());
        async move { app.get(&c, &format!("/pages/{id}")).await.1["watching"] == true }
    };
    assert!(!watching(&editor).await);
    assert_eq!(app.put(&editor, &format!("/pages/{id}/content"), json!({"markdown": "v2"})).await.0, 200);
    assert!(watching(&editor).await, "editing signs you up");
    assert_eq!(app.delete(&editor, &format!("/pages/{id}/watch")).await, 204);
    app.put(&editor, &format!("/pages/{id}/content"), json!({"markdown": "v3"})).await;
    assert!(!watching(&editor).await, "stopping on purpose sticks");
    app.put(&editor, &format!("/pages/{id}/watch"), json!({})).await;
    assert!(watching(&editor).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn watching_a_page_and_the_pages_below() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "SUB", "name": "Subtree"})).await;
    let (bob, _) = app.user(&owner, "bob@acme.test", "member").await;
    let page = |title: &'static str, parent: Option<String>| {
        let owner = owner.clone();
        let app = &app;
        async move {
            let (_, p) = app.post(&owner, "/pages", json!({"spaceKey": "SUB", "title": title, "parentId": parent})).await;
            p["id"].as_str().unwrap().to_string()
        }
    };
    let guide = page("Guide", None).await;
    let chapter = page("Chapter", Some(guide.clone())).await;
    let section = page("Section", Some(chapter.clone())).await;
    let elsewhere = page("Elsewhere", None).await;
    let bobs = |kind: &'static str| {
        let bob = bob.clone();
        let app = &app;
        async move {
            let (_, n) = app.get(&bob, "/notifications").await;
            n["items"].as_array().unwrap().iter().filter(|n| n["kind"] == kind).map(|n| n["pageId"].as_str().unwrap().to_string()).collect::<Vec<_>>()
        }
    };

    // a plain watch (no body) is just the page
    let (st, _) = app.put(&bob, &format!("/pages/{guide}/watch"), json!({})).await;
    assert_eq!(st, 204);
    app.put(&owner, &format!("/pages/{section}/content"), json!({"markdown": "one"})).await;
    assert!(bobs("page_updated").await.is_empty());

    // with the pages below: changes anywhere below and new pages there
    let (st, _) = app.put(&bob, &format!("/pages/{guide}/watch"), json!({"includeChildren": true})).await;
    assert_eq!(st, 204);
    let (_, s) = app.get(&bob, &format!("/pages/{section}")).await;
    assert_eq!((s["watching"].as_bool(), s["watchedThrough"]["id"].as_str()), (Some(false), Some(guide.as_str())));
    let (_, g) = app.get(&bob, &format!("/pages/{guide}")).await;
    assert_eq!(g["watchingChildren"], true);
    app.put(&owner, &format!("/pages/{section}/content"), json!({"markdown": "two"})).await;
    app.put(&owner, &format!("/pages/{elsewhere}/content"), json!({"markdown": "not watched"})).await;
    assert_eq!(bobs("page_updated").await, std::slice::from_ref(&section));
    let appendix = page("Appendix", Some(chapter.clone())).await;
    assert_eq!(bobs("page_created").await, std::slice::from_ref(&appendix));

    // stopping to watch one page below opts out of just that page
    app.delete(&bob, &format!("/pages/{section}/watch")).await;
    app.put(&owner, &format!("/pages/{section}/content"), json!({"markdown": "three"})).await;
    app.put(&owner, &format!("/pages/{chapter}/content"), json!({"markdown": "chapter"})).await;
    assert_eq!(bobs("page_updated").await.iter().filter(|p| **p == section).count(), 1);
    assert!(bobs("page_updated").await.contains(&chapter));

    // a minor change through the API notifies nobody
    let before = bobs("page_updated").await.len();
    app.put(&owner, &format!("/pages/{chapter}/content"), json!({"markdown": "chapter, typo fixed", "minor": true})).await;
    assert_eq!(bobs("page_updated").await.len(), before);
}

#[tokio::test(flavor = "multi_thread")]
async fn people_directory_and_profiles() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (bob, bob_id) = app.user(&owner, "bob@acme.test", "member").await;
    let (guest, _) = app.user(&owner, "gus@acme.test", "guest").await;
    let (_, me) = app.get(&owner, "/me").await;
    let owner_id = me["user"]["id"].as_str().unwrap().to_string();

    let (st, p) = app
        .put(
            &owner,
            "/me/profile",
            json!({"jobTitle": "CTO", "department": "Engineering", "location": "Zurich", "timezone": "Europe/Zurich", "bio": "Builds wikis."}),
        )
        .await;
    assert_eq!(st, 200, "{p}");
    assert_eq!(p["jobTitle"], "CTO");
    app.put(&bob, "/me/profile", json!({"jobTitle": "Developer", "department": "engineering"})).await;
    for bad in [json!({"timezone": "not a zone"}), json!({"jobTitle": "x".repeat(101)})] {
        let (st, _) = app.put(&bob, "/me/profile", bad).await;
        assert_eq!(st, 400);
    }
    // empty clears a field, fields left out stay
    app.put(&bob, "/me/profile", json!({"location": "Bern"})).await;
    let (_, p) = app.put(&bob, "/me/profile", json!({"location": ""})).await;
    assert_eq!((p["location"].clone(), p["jobTitle"].clone()), (serde_json::Value::Null, json!("Developer")));

    // the directory: search, departments (case-insensitive), no e-mail addresses
    let (_, d) = app.get(&bob, "/people").await;
    let names: Vec<&str> = d["people"].as_array().unwrap().iter().map(|p| p["name"].as_str().unwrap()).collect();
    assert!(names.contains(&"Owner") && names.contains(&"bob"), "{names:?}");
    assert!(d["people"][0].get("email").is_none());
    assert_eq!(d["departments"], json!([{"name": "Engineering", "count": 2}]));
    let (_, d) = app.get(&bob, "/people?q=zurich").await;
    assert_eq!(d["people"].as_array().unwrap().len(), 1);
    let (_, d) = app.get(&bob, "/people?department=ENGINEERING").await;
    assert_eq!(d["people"].as_array().unwrap().len(), 2);
    let (_, d) = app.get(&guest, "/people").await;
    assert!(d["people"].as_array().unwrap().is_empty(), "guests don't get the directory");

    // a profile lists what the person edited lately, only what the viewer can see
    app.post(&owner, "/spaces", json!({"key": "PPL", "name": "People"})).await;
    let (_, open) = app.post(&owner, "/pages", json!({"spaceKey": "PPL", "title": "Open notes"})).await;
    let (_, secret) = app.post(&owner, "/pages", json!({"spaceKey": "PPL", "title": "Salary review"})).await;
    let secret = secret["id"].as_str().unwrap().to_string();
    app.put(&owner, &format!("/pages/{secret}/restrictions"), json!({"restrictions": [{"kind": "view", "subjectType": "user", "subjectId": owner_id}]})).await;
    let (st, prof) = app.get(&bob, &format!("/people/{owner_id}")).await;
    assert_eq!(st, 200);
    assert_eq!(prof["bio"], "Builds wikis.");
    assert!(prof["email"].is_null(), "only admins and the person see the address");
    let titles: Vec<&str> = prof["recentPages"].as_array().unwrap().iter().map(|p| p["title"].as_str().unwrap()).collect();
    assert!(titles.contains(&"Open notes") && !titles.contains(&"Salary review"), "{titles:?}");
    assert_eq!(prof["recentPages"][0]["spaceKey"], "PPL");
    let _ = open;
    let (_, own) = app.get(&bob, &format!("/people/{bob_id}")).await;
    assert_eq!(own["email"], "bob@acme.test");
    let (st, _) = app.get(&guest, &format!("/people/{owner_id}")).await;
    assert_eq!(st, 404);
}

#[tokio::test(flavor = "multi_thread")]
async fn scheduled_publishing() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "PUB", "name": "Publishing", "defaultRole": "editor"})).await;
    let (bob, _) = app.user(&owner, "bob@acme.test", "member").await;
    let (_, d) = app.post(&owner, "/pages", json!({"spaceKey": "PUB", "title": "Launch post", "draft": true})).await;
    let draft = d["id"].as_str().unwrap().to_string();
    let soon = |secs: i64| (chrono::Utc::now() + chrono::Duration::seconds(secs)).to_rfc3339();

    for at in [soon(-60), soon(400 * 24 * 3600)] {
        let (st, _) = app.put(&owner, &format!("/pages/{draft}/publish-schedule"), json!({ "at": at })).await;
        assert_eq!(st, 400, "{at}");
    }
    let (st, _) = app.put(&bob, &format!("/pages/{draft}/publish-schedule"), json!({ "at": soon(3600) })).await;
    assert!(st >= 400, "someone else's draft");
    let (st, r) = app.put(&owner, &format!("/pages/{draft}/publish-schedule"), json!({ "at": soon(3600) })).await;
    assert_eq!(st, 200, "{r}");
    let (_, p) = app.get(&owner, &format!("/pages/{draft}")).await;
    assert!(p["publishAt"].is_string() && p["draft"] == true);
    // not due yet: nothing happens
    assert_eq!(wikicraft::routes::pages::publish_scheduled(&app.state).await.unwrap(), 0);

    // its time has come
    sqlx::query("UPDATE pages SET publish_at = now() - interval '1 second' WHERE id = $1::uuid").bind(&draft).execute(&app.state.db).await.unwrap();
    assert_eq!(wikicraft::routes::pages::publish_scheduled(&app.state).await.unwrap(), 1);
    let (st, p) = app.get(&bob, &format!("/pages/{draft}")).await;
    assert_eq!(st, 200, "everybody sees it now");
    assert_eq!((p["draft"].as_bool(), p["publishAt"].is_null()), (Some(false), true));
    let (_, versions) = app.get(&owner, &format!("/pages/{draft}/versions")).await;
    assert!(versions.as_array().unwrap().iter().any(|v| v["message"] == "Published"));

    // cancelled schedules stay drafts
    let (_, d2) = app.post(&owner, "/pages", json!({"spaceKey": "PUB", "title": "Maybe later", "draft": true})).await;
    let d2 = d2["id"].as_str().unwrap().to_string();
    app.put(&owner, &format!("/pages/{d2}/publish-schedule"), json!({ "at": soon(3600) })).await;
    assert_eq!(app.delete(&owner, &format!("/pages/{d2}/publish-schedule")).await, 204);
    let (_, p) = app.get(&owner, &format!("/pages/{d2}")).await;
    assert!(p["publishAt"].is_null() && p["draft"] == true);

    // an author who can't edit there any more doesn't publish
    let (_, d3) = app.post(&bob, "/pages", json!({"spaceKey": "PUB", "title": "Bob's post", "draft": true})).await;
    let d3 = d3["id"].as_str().unwrap().to_string();
    let (st, _) = app.put(&bob, &format!("/pages/{d3}/publish-schedule"), json!({ "at": soon(3600) })).await;
    assert_eq!(st, 200);
    app.patch(&owner, "/spaces/PUB", json!({"defaultRole": "viewer"})).await;
    sqlx::query("UPDATE pages SET publish_at = now() - interval '1 second' WHERE id = $1::uuid").bind(&d3).execute(&app.state.db).await.unwrap();
    assert_eq!(wikicraft::routes::pages::publish_scheduled(&app.state).await.unwrap(), 0);
    let draft_still: bool = sqlx::query_scalar("SELECT draft FROM pages WHERE id = $1::uuid").bind(&d3).fetch_one(&app.state.db).await.unwrap();
    assert!(draft_still);
}

#[tokio::test(flavor = "multi_thread")]
async fn profile_pictures() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (bob, _) = app.user(&owner, "bob@acme.test", "member").await;
    let (_, me) = app.get(&owner, "/me").await;
    let owner_id = me["user"]["id"].as_str().unwrap().to_string();
    let upload = |bytes: Vec<u8>, name: &'static str| {
        let (app, owner) = (&app, &owner);
        async move {
            let form = reqwest::multipart::Form::new().part("file", reqwest::multipart::Part::bytes(bytes).file_name(name));
            let r = owner.post(app.url("/me/avatar")).multipart(form).send().await.unwrap();
            (r.status().as_u16(), r.json::<serde_json::Value>().await.unwrap_or_default())
        }
    };
    // a 600×400 photo becomes a 256×256 PNG
    let img = image::RgbImage::from_fn(600, 400, |x, y| image::Rgb([(x % 256) as u8, (y % 256) as u8, 128]));
    let mut png = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgb8(img).write_to(&mut png, image::ImageFormat::Png).unwrap();
    let (st, r) = upload(png.into_inner(), "me.png").await;
    assert_eq!(st, 200, "{r}");
    let url = r["avatarUrl"].as_str().unwrap().to_string();
    assert!(url.starts_with(&format!("/api/users/{owner_id}/avatar?v=")));
    let res = bob.get(format!("{}{url}", app.base)).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers()["content-type"], "image/png");
    let served = image::load_from_memory(&res.bytes().await.unwrap()).unwrap();
    assert_eq!((served.width(), served.height()), (256, 256));
    let (_, map) = app.get(&bob, "/people/avatars").await;
    assert_eq!(map[&owner_id], url.as_str());

    // not a picture, whatever its name says
    let (st, _) = upload(b"<html><script>alert(1)</script></html>".to_vec(), "evil.png").await;
    assert_eq!(st, 400);

    // removed: initials again
    assert_eq!(app.delete(&owner, "/me/avatar").await, 204);
    let (_, map) = app.get(&bob, "/people/avatars").await;
    assert!(map.get(&owner_id).is_none());
    let res = bob.get(format!("{}/api/users/{owner_id}/avatar", app.base)).send().await.unwrap();
    assert_eq!(res.status(), 404);
}

#[tokio::test(flavor = "multi_thread")]
async fn drawio_setting() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (_, f) = app.get(&owner, "/features").await;
    assert_eq!(f["drawioUrl"], "https://embed.diagrams.net", "diagrams.net by default");
    for bad in ["http://draw.example", "https://draw.example/?x=1", "javascript:alert(1)"] {
        let (st, _) = app.put(&owner, "/admin/settings", json!({"drawioUrl": bad})).await;
        assert_eq!(st, 400, "{bad}");
    }
    let (st, s) = app.put(&owner, "/admin/settings", json!({"drawioUrl": "https://draw.acme.test/"})).await;
    assert_eq!(st, 200);
    assert_eq!(s["drawioUrl"], "https://draw.acme.test");
    let (_, f) = app.get(&owner, "/features").await;
    assert_eq!(f["drawioUrl"], "https://draw.acme.test");
    app.put(&owner, "/admin/settings", json!({"drawioUrl": ""})).await;
    let (_, f) = app.get(&owner, "/features").await;
    assert!(f["drawioUrl"].is_null(), "off");
}

#[tokio::test(flavor = "multi_thread")]
async fn task_reminders_on_the_due_date() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "TSK", "name": "Tasks"})).await;
    let (bob, bob_id) = app.user(&owner, "bob@acme.test", "member").await;
    let (st, _) = app.put(&bob, "/me/profile", json!({"timezone": "Mars/Olympus"})).await;
    assert_eq!(st, 400, "time zones the database doesn't know are refused");
    // a time zone where it's past 8 in the morning right now, so today's tasks are due
    let tz: String = sqlx::query_scalar(
        "SELECT name FROM pg_timezone_names WHERE name LIKE '%/%' AND extract(hour FROM now() AT TIME ZONE name) BETWEEN 9 AND 22 ORDER BY name LIMIT 1",
    )
    .fetch_one(&app.state.db)
    .await
    .unwrap();
    let (st, _) = app.put(&bob, "/me/profile", json!({"timezone": tz})).await;
    assert_eq!(st, 200);
    let today: String = sqlx::query_scalar("SELECT ((now() AT TIME ZONE $1)::date)::text").bind(&tz).fetch_one(&app.state.db).await.unwrap();
    let task = |text: &str, due: &str, done: bool| {
        json!({"type": "taskItem", "attrs": {"checked": done}, "content": [{"type": "paragraph", "content": [
            {"type": "text", "text": format!("{text} ")}, {"type": "mention", "attrs": {"id": bob_id, "label": "bob"}}, {"type": "date", "attrs": {"date": due}}
        ]}]})
    };
    let doc = json!({"type": "doc", "content": [{"type": "taskList", "content": [
        task("Send the invoice", &today, false),
        task("Already done", &today, true),
        task("Next month", "2099-01-01", false),
        task("Long overdue", "2020-01-01", false),
    ]}]});
    app.post(&owner, "/pages", json!({"spaceKey": "TSK", "title": "Billing", "content": doc})).await;

    assert_eq!(wikicraft::routes::tasks::remind_due_tasks(&app.state).await.unwrap(), 1, "only the open task due today");
    assert_eq!(wikicraft::routes::tasks::remind_due_tasks(&app.state).await.unwrap(), 0, "once per task and due date");
    let (_, n) = app.get(&bob, "/notifications").await;
    let due: Vec<&serde_json::Value> = n["items"].as_array().unwrap().iter().filter(|i| i["kind"] == "task_due").collect();
    assert_eq!(due.len(), 1);
    assert_eq!(due[0]["data"]["text"], "Send the invoice");
    assert_eq!(due[0]["pageTitle"], "Billing");
    // muted: not listed
    app.put(&bob, "/me/preferences", json!({"muted": ["task_due"]})).await;
    let (_, n) = app.get(&bob, "/notifications").await;
    assert!(n["items"].as_array().unwrap().iter().all(|i| i["kind"] != "task_due"));
}

#[tokio::test]
async fn workspace_look_and_dates() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (bob, bob_id) = app.user(&owner, "look@acme.test", "member").await;
    let (_, me) = app.get(&bob, "/me").await;
    assert!(me["workspace"]["accentColor"].is_null());
    assert_eq!(me["workspace"]["dateFormat"], "auto");
    assert!(me["workspace"]["timeZone"].is_null() && me["timeZone"].is_null());

    assert_eq!(app.put(&bob, "/admin/workspace", json!({"accentColor": "#123456"})).await.0, 403);
    for bad in [json!({"accentColor": "red"}), json!({"accentColor": "#12345g"}), json!({"dateFormat": "yy/mm"}), json!({"timeZone": "Mars/Olympus"})] {
        assert_eq!(app.put(&owner, "/admin/workspace", bad.clone()).await.0, 400, "{bad}");
    }
    let (st, w) = app.put(&owner, "/admin/workspace", json!({"accentColor": " #0E7C66 ", "dateFormat": "dd.mm.yyyy", "timeZone": "Europe/Zurich"})).await;
    assert_eq!(st, 200);
    assert_eq!(
        w,
        json!({"name": "Acme", "accentColor": "#0e7c66", "dateFormat": "dd.mm.yyyy", "timeZone": "Europe/Zurich", "defaultLanguage": null, "defaultPageOpenMode": "edit"})
    );
    let (_, me) = app.get(&bob, "/me").await;
    assert_eq!((me["workspace"]["accentColor"].as_str(), me["workspace"]["timeZone"].as_str()), (Some("#0e7c66"), Some("Europe/Zurich")));
    // a person's own time zone is reported next to the workspace's
    app.put(&bob, "/me/profile", json!({"timezone": "Asia/Tokyo"})).await;
    assert_eq!(app.get(&bob, "/me").await.1["timeZone"], "Asia/Tokyo");
    // "" goes back to the defaults; the name alone leaves them alone
    let (_, w) = app.put(&owner, "/admin/workspace", json!({"accentColor": "", "timeZone": ""})).await;
    assert!(w["accentColor"].is_null() && w["timeZone"].is_null());
    assert_eq!(app.put(&owner, "/admin/workspace", json!({"name": "Acme"})).await.1["dateFormat"], "dd.mm.yyyy");

    // due-task reminders use the workspace's time zone for people without their own
    app.put(&bob, "/me/profile", json!({"timezone": ""})).await;
    let tz: String = sqlx::query_scalar(
        "SELECT name FROM pg_timezone_names WHERE name LIKE '%/%' AND extract(hour FROM now() AT TIME ZONE name) BETWEEN 9 AND 22 ORDER BY name LIMIT 1",
    )
    .fetch_one(&app.state.db)
    .await
    .unwrap();
    app.put(&owner, "/admin/workspace", json!({"timeZone": tz})).await;
    let today: String = sqlx::query_scalar("SELECT ((now() AT TIME ZONE $1)::date)::text").bind(&tz).fetch_one(&app.state.db).await.unwrap();
    app.post(&owner, "/spaces", json!({"key": "LK", "name": "Look"})).await;
    let doc = json!({"type": "doc", "content": [{"type": "taskList", "content": [{"type": "taskItem", "attrs": {"checked": false}, "content": [{"type": "paragraph", "content": [
        {"type": "text", "text": "Ship it "}, {"type": "mention", "attrs": {"id": bob_id, "label": "bob"}}, {"type": "date", "attrs": {"date": today}}
    ]}]}]}]});
    app.post(&owner, "/pages", json!({"spaceKey": "LK", "title": "Plan", "content": doc})).await;
    assert_eq!(wikicraft::routes::tasks::remind_due_tasks(&app.state).await.unwrap(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn blog_atom_feed() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "NEWS", "name": "News & Updates"})).await;
    let (_, post) = app
        .post(&owner, "/pages", json!({"spaceKey": "NEWS", "kind": "blog", "title": "Release <2.0>", "markdown": "We shipped. See [the notes](/pages/123)."}))
        .await;
    app.post(&owner, "/pages", json!({"spaceKey": "NEWS", "kind": "blog", "title": "Not yet", "markdown": "secret", "draft": true})).await;
    let feed_url = format!("{}/api/spaces/NEWS/blog.atom", app.base);

    let r = owner.get(&feed_url).send().await.unwrap();
    assert_eq!(r.status(), 200);
    assert!(r.headers()["content-type"].to_str().unwrap().starts_with("application/atom+xml"));
    let xml = r.text().await.unwrap();
    assert!(xml.starts_with("<?xml") && xml.contains("<feed xmlns=\"http://www.w3.org/2005/Atom\">"));
    assert!(xml.contains("<title>News &amp; Updates · Blog</title>"));
    assert!(xml.contains("<title>Release &lt;2.0&gt;</title>"), "titles are escaped");
    assert!(xml.contains(&format!("{}/pages/{}", app.base, post["id"].as_str().unwrap())));
    assert!(xml.contains(&format!("href=&quot;{}/pages/123&quot;", app.base)), "links are absolute: {xml}");
    assert!(!xml.contains("Not yet"), "no drafts");

    // a private space has no anonymous feed; a public one has
    assert!(reqwest::get(&feed_url).await.unwrap().status().is_client_error());
    let (st, _) = app.patch(&owner, "/spaces/NEWS", json!({"anonymousAccess": true})).await;
    assert_eq!(st, 200);
    let r = reqwest::get(&feed_url).await.unwrap();
    assert_eq!(r.status(), 200);
    assert!(r.text().await.unwrap().contains("We shipped."));
}

#[tokio::test(flavor = "multi_thread")]
async fn copying_pages_to_another_space_with_their_attachments() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "SRC", "name": "Source"})).await;
    app.post(&owner, "/spaces", json!({"key": "DST", "name": "Destination", "defaultRole": "viewer"})).await;
    let (bob, _) = app.user(&owner, "bob@acme.test", "member").await;
    let (_, page) = app.post(&owner, "/pages", json!({"spaceKey": "SRC", "title": "Diagram page", "blank": true})).await;
    let page = page["id"].as_str().unwrap().to_string();
    let form = reqwest::multipart::Form::new().part("file", reqwest::multipart::Part::bytes(b"\x89PNG\r\n\x1a\nfake".to_vec()).file_name("arch.png"));
    let up: serde_json::Value = owner.post(app.url(&format!("/pages/{page}/attachments"))).multipart(form).send().await.unwrap().json().await.unwrap();
    let att = up[0]["id"].as_str().unwrap().to_string();
    let content =
        json!({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "image", "attrs": {"src": format!("/api/attachments/{att}/content")}}]}]});
    app.put(&owner, &format!("/pages/{page}/content"), json!({ "content": content })).await;
    app.post(&owner, "/pages", json!({"spaceKey": "SRC", "title": "Child", "parentId": page, "blank": true})).await;

    // into another space: the copy has its own attachment, sharing the stored file
    let (st, copy) = app.post(&owner, &format!("/pages/{page}/copy"), json!({"spaceKey": "DST", "includeChildren": true})).await;
    assert_eq!(st, 201, "{copy}");
    assert_eq!(copy["copied"], 2);
    let copy_id = copy["id"].as_str().unwrap();
    let (_, c) = app.get(&owner, &format!("/pages/{copy_id}")).await;
    assert_eq!((c["spaceKey"].as_str(), c["parentId"].is_null()), (Some("DST"), true));
    let (_, atts) = app.get(&owner, &format!("/pages/{copy_id}/attachments")).await;
    let new_att = atts[0]["id"].as_str().unwrap().to_string();
    assert_ne!(new_att, att);
    assert!(c["content"].to_string().contains(&format!("/api/attachments/{new_att}/content")), "{}", c["content"]);
    let body = owner.get(app.url(&format!("/attachments/{new_att}/content"))).send().await.unwrap().bytes().await.unwrap();
    assert_eq!(&body[..], b"\x89PNG\r\n\x1a\nfake");
    let (_, kids) = app.get(&owner, &format!("/pages/{copy_id}/children")).await;
    assert_eq!(kids[0]["title"], "Child");

    // without attachments, if asked
    let (_, bare) = app.post(&owner, &format!("/pages/{page}/copy"), json!({"includeAttachments": false})).await;
    let (_, atts) = app.get(&owner, &format!("/pages/{}/attachments", bare["id"].as_str().unwrap())).await;
    assert!(atts.as_array().unwrap().is_empty());

    // only into spaces you may write in
    let (st, _) = app.post(&bob, &format!("/pages/{page}/copy"), json!({"spaceKey": "DST"})).await;
    assert_eq!(st, 403);
}

#[tokio::test(flavor = "multi_thread")]
async fn attachment_size_type_and_storage_rules() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (member, _) = app.user(&owner, "mia@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "AT", "name": "Attachments", "defaultRole": "editor"})).await;
    let (_, page) = app.post(&owner, "/pages", json!({"spaceKey": "AT", "title": "Files"})).await;
    let page = page["id"].as_str().unwrap().to_string();
    let upload = |c: &reqwest::Client, name: &str, size: usize| {
        let form = reqwest::multipart::Form::new().part("file", reqwest::multipart::Part::bytes(vec![b'x'; size]).file_name(name.to_string()));
        c.post(app.url(&format!("/pages/{page}/attachments"))).multipart(form).send()
    };
    const MB: usize = 1024 * 1024;

    // only admins set the rules; values are checked
    assert_eq!(app.put(&member, "/admin/settings", json!({"attachments": {"maxFileMb": 1}})).await.0, 403);
    for bad in [json!({"maxFileMb": 513}), json!({"blockedTypes": ["e x e"]}), json!({"spaceQuotaMb": -1}), json!({"colour": 1})] {
        assert_eq!(app.put(&owner, "/admin/settings", json!({ "attachments": bad })).await.0, 400, "{bad}");
    }
    let (st, s) = app.put(&owner, "/admin/settings", json!({"attachments": {"maxFileMb": 1, "blockedTypes": ".EXE, bat", "spaceQuotaMb": 2}})).await;
    assert_eq!(st, 200, "{s}");
    assert_eq!(s["attachments"], json!({"maxFileMb": 1, "blockedTypes": ["exe", "bat"], "allowedTypes": [], "spaceQuotaMb": 2, "workspaceQuotaMb": 0}));
    assert_eq!(app.get(&member, "/features").await.1["maxFileMb"], 1);

    // size and type
    let r = upload(&member, "big.pdf", MB + 1).await.unwrap();
    assert_eq!(r.status(), 400);
    assert!(r.text().await.unwrap().contains("larger than 1 MB"));
    let r = upload(&member, "setup.EXE", 10).await.unwrap();
    assert_eq!(r.status(), 400);
    assert!(r.text().await.unwrap().contains(".exe files can't be uploaded"));
    // storage per space counts every version
    assert_eq!(upload(&member, "a.pdf", MB).await.unwrap().status(), 201);
    assert_eq!(upload(&member, "a.pdf", MB - 10).await.unwrap().status(), 201, "a new version of a.pdf");
    let r = upload(&member, "b.pdf", 20).await.unwrap();
    assert_eq!(r.status(), 400);
    assert!(r.text().await.unwrap().contains("this space is full"));
    let (_, spaces) = app.get(&owner, "/admin/spaces").await;
    let at = spaces.as_array().unwrap().iter().find(|s| s["key"] == "AT").unwrap();
    assert_eq!(at["storageBytes"], (2 * MB - 10) as u64);
    // a wiki-wide limit too; an allow-list replaces the block-list's job
    app.put(&owner, "/admin/settings", json!({"attachments": {"spaceQuotaMb": 0, "workspaceQuotaMb": 3, "allowedTypes": ["pdf", "png"]}})).await;
    let r = upload(&member, "notes.txt", 5).await.unwrap();
    assert_eq!(r.status(), 400);
    assert!(r.text().await.unwrap().contains("only these file types can be uploaded here: pdf, png"));
    assert_eq!(upload(&member, "c.png", MB).await.unwrap().status(), 201);
    let r = upload(&member, "d.png", MB).await.unwrap();
    assert_eq!(r.status(), 400);
    assert!(r.text().await.unwrap().contains("the wiki is full"));
    let (_, s) = app.get(&owner, "/admin/settings").await;
    assert_eq!(s["attachmentStorageBytes"], (3 * MB - 10) as u64);

    // imports keep the rules: refused files stay out and are reported
    let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let o = zip::write::SimpleFileOptions::default();
    use std::io::Write;
    w.start_file("Guide.md", o).unwrap();
    w.write_all(b"# Guide\n\n![shot](shot.gif)\n").unwrap();
    w.start_file("shot.gif", o).unwrap();
    w.write_all(b"GIF89a").unwrap();
    let zip = w.finish().unwrap().into_inner();
    let form = reqwest::multipart::Form::new().text("spaceKey", "AT").part("file", reqwest::multipart::Part::bytes(zip).file_name("guide.zip"));
    let r = member.post(app.url("/imports/markdown")).multipart(form).send().await.unwrap();
    assert_eq!(r.status(), 201);
    let res: Value = r.json().await.unwrap();
    assert_eq!(res["attachments"], 0);
    assert!(res["skippedFiles"][0].as_str().unwrap().contains("shot.gif"), "{res}");
}

#[tokio::test(flavor = "multi_thread")]
async fn system_information_for_admins() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (member, _) = app.user(&owner, "mia@acme.test", "member").await;
    assert_eq!(app.get(&member, "/admin/system").await.0, 403);
    app.post(&owner, "/spaces", json!({"key": "SYS", "name": "System"})).await;
    let (st, s) = app.get(&owner, "/admin/system").await;
    assert_eq!(st, 200, "{s}");
    assert_eq!(s["version"], env!("CARGO_PKG_VERSION"));
    // built from a git checkout: the commit and its date (#34)
    let commit = s["build"]["commit"].as_str().unwrap_or_else(|| panic!("no build commit: {s}"));
    assert!(commit.len() == 40 && commit.chars().all(|c| c.is_ascii_hexdigit()), "{s}");
    let date = s["build"]["date"].as_str().unwrap();
    assert!(date.len() == 8 && date.starts_with("20") && date.chars().all(|c| c.is_ascii_digit()), "{s}");
    assert!(s["database"]["version"].as_str().unwrap().chars().next().unwrap().is_ascii_digit(), "{s}");
    assert!(s["database"]["sizeBytes"].as_i64().unwrap() > 0);
    assert!(s["database"]["schema"].as_i64().unwrap() >= 47, "latest migration: {s}");
    assert_eq!(s["jobs"], json!({"queued": 0, "running": 0, "failedLastDay": 0}));
    assert!(matches!(s["search"]["backend"].as_str(), Some("tantivy" | "postgres")));
    assert!(s["search"]["pages"].as_i64().unwrap() >= 1, "the space's home page");
    assert_eq!(s["mail"]["enabled"], false);
    assert!(s["storage"]["backend"].is_string());
}

/// A stand-in for clamd: answers INSTREAM, finding anything containing "EICAR".
async fn fake_clamd() -> std::net::SocketAddr {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            tokio::spawn(async move {
                let mut cmd = [0u8; 10];
                if s.read_exact(&mut cmd).await.is_err() || &cmd != b"zINSTREAM\0" {
                    return;
                }
                let mut data = Vec::new();
                loop {
                    let mut len = [0u8; 4];
                    if s.read_exact(&mut len).await.is_err() {
                        return;
                    }
                    let n = u32::from_be_bytes(len) as usize;
                    if n == 0 {
                        break;
                    }
                    let mut chunk = vec![0u8; n];
                    if s.read_exact(&mut chunk).await.is_err() {
                        return;
                    }
                    data.extend(chunk);
                }
                let reply: &[u8] = if data.windows(5).any(|w| w == b"EICAR") { b"stream: Eicar-Test-Signature FOUND\0" } else { b"stream: OK\0" };
                let _ = s.write_all(reply).await;
            });
        }
    });
    addr
}

#[tokio::test(flavor = "multi_thread")]
async fn uploads_are_scanned_for_viruses() {
    let clamd = fake_clamd().await;
    let app = common::spawn_with(|c| c.clamav = Some(format!("tcp://{clamd}"))).await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "AV", "name": "Scanned"})).await;
    let (_, page) = app.post(&owner, "/pages", json!({"spaceKey": "AV", "title": "Files"})).await;
    let page = page["id"].as_str().unwrap().to_string();
    let upload = |app: &common::TestApp, c: &reqwest::Client, page: &str, name: &str, data: &[u8]| {
        let form = reqwest::multipart::Form::new().part("file", reqwest::multipart::Part::bytes(data.to_vec()).file_name(name.to_string()));
        c.post(app.url(&format!("/pages/{page}/attachments"))).multipart(form).send()
    };
    // a large clean file goes through in chunks
    let big = vec![b'a'; 300 * 1024];
    assert_eq!(upload(&app, &owner, &page, "clean.bin", &big).await.unwrap().status(), 201);
    let eicar = b"X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
    let r = upload(&app, &owner, &page, "invoice.pdf", eicar).await.unwrap();
    assert_eq!(r.status(), 400);
    assert!(r.text().await.unwrap().contains("found Eicar-Test-Signature"));
    let (_, atts) = app.get(&owner, &format!("/pages/{page}/attachments")).await;
    assert_eq!(atts.as_array().unwrap().len(), 1, "the infected file isn't stored");
    let (_, audit) = app.get(&owner, "/admin/audit").await;
    let ev = audit.as_array().unwrap().iter().find(|e| e["action"] == "upload.infected").cloned().unwrap();
    assert_eq!(ev["data"]["file"], "invoice.pdf");

    // imports leave infected files out and say so
    let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let o = zip::write::SimpleFileOptions::default();
    use std::io::Write;
    w.start_file("Guide.md", o).unwrap();
    w.write_all(b"# Guide\n\n![a](a.png) ![b](b.png)\n").unwrap();
    w.start_file("a.png", o).unwrap();
    w.write_all(b"\x89PNG\r\n\x1a\nfine").unwrap();
    w.start_file("b.png", o).unwrap();
    w.write_all(eicar).unwrap();
    let zip = w.finish().unwrap().into_inner();
    let form = reqwest::multipart::Form::new().text("spaceKey", "AV").part("file", reqwest::multipart::Part::bytes(zip).file_name("guide.zip"));
    let res: Value = owner.post(app.url("/imports/markdown")).multipart(form).send().await.unwrap().json().await.unwrap();
    assert_eq!(res["attachments"], 1, "{res}");
    assert!(res["skippedFiles"][0].as_str().unwrap().contains("b.png: the virus scanner found"), "{res}");

    // no scanner reachable: refused, unless the wiki fails open
    let gone = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap()
    };
    let closed = common::spawn_with(|c| c.clamav = Some(format!("tcp://{gone}"))).await;
    let o2 = closed.setup().await;
    closed.post(&o2, "/spaces", json!({"key": "AV", "name": "Scanned"})).await;
    let (_, p2) = closed.post(&o2, "/pages", json!({"spaceKey": "AV", "title": "Files"})).await;
    let r = upload(&closed, &o2, p2["id"].as_str().unwrap(), "notes.txt", b"hello").await.unwrap();
    assert_eq!(r.status(), 400);
    assert!(r.text().await.unwrap().contains("virus scanner couldn't check"));
    let open = common::spawn_with(|c| {
        c.clamav = Some(format!("tcp://{gone}"));
        c.clamav_fail_open = true;
    })
    .await;
    let o3 = open.setup().await;
    open.post(&o3, "/spaces", json!({"key": "AV", "name": "Scanned"})).await;
    let (_, p3) = open.post(&o3, "/pages", json!({"spaceKey": "AV", "title": "Files"})).await;
    assert_eq!(upload(&open, &o3, p3["id"].as_str().unwrap(), "notes.txt", b"hello").await.unwrap().status(), 201);
}

#[tokio::test(flavor = "multi_thread")]
async fn interface_language() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (member, _) = app.user(&owner, "lena@acme.test", "member").await;
    let (_, me) = app.get(&member, "/me").await;
    assert_eq!(me["language"], Value::Null, "nobody chose one yet");
    assert_eq!(me["workspace"]["defaultLanguage"], Value::Null);
    // the workspace default (admins) …
    assert_eq!(app.put(&member, "/admin/workspace", json!({"defaultLanguage": "de"})).await.0, 403);
    let (st, ws) = app.put(&owner, "/admin/workspace", json!({"defaultLanguage": "DE"})).await;
    assert_eq!(st, 200, "{ws}");
    assert_eq!(ws["defaultLanguage"], "de");
    // a refusal with placeholders: English message, plus the template and its values for the browser's catalogs
    let (st, err) = app.put(&owner, "/admin/workspace", json!({"defaultLanguage": "tlh"})).await;
    assert_eq!(st, 400);
    assert_eq!(err["error"], "bad_request");
    assert_eq!(err["template"], "language must be one of {known}");
    let known = err["vars"]["known"].as_str().unwrap();
    assert!(known.contains("de") && known.contains("fr"), "{err}");
    assert_eq!(err["message"], format!("language must be one of {known}"));
    assert_eq!(app.get(&member, "/me").await.1["workspace"]["defaultLanguage"], "de");
    assert_eq!(app.put(&member, "/admin/workspace", json!({"defaultLanguage": "de-x-sie"})).await.0, 403);
    assert_eq!(app.put(&owner, "/admin/workspace", json!({"defaultLanguage": "de-x-sie"})).await.1["defaultLanguage"], "de-x-sie");
    // … and the person's own choice, which an empty value clears
    assert_eq!(app.put(&member, "/me/profile", json!({"language": "de-x-sie"})).await.0, 200);
    assert_eq!(app.get(&member, "/me").await.1["language"], "de-x-sie");
    assert_eq!(app.put(&member, "/me/profile", json!({"language": "xx"})).await.0, 400);
    assert_eq!(app.put(&member, "/me/profile", json!({"language": ""})).await.0, 200);
    assert_eq!(app.get(&member, "/me").await.1["language"], Value::Null);
    assert_eq!(app.put(&owner, "/admin/workspace", json!({"defaultLanguage": ""})).await.1["defaultLanguage"], Value::Null);
}

#[tokio::test(flavor = "multi_thread")]
async fn tree_expand_on_open() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (member, _) = app.user(&owner, "tia@acme.test", "member").await;
    assert_eq!(app.get(&member, "/me").await.1["treeExpandOnOpen"], true, "as before");
    assert_eq!(app.put(&member, "/me/profile", json!({"treeExpandOnOpen": false})).await.0, 200);
    assert_eq!(app.get(&member, "/me").await.1["treeExpandOnOpen"], false);
    assert_eq!(app.get(&owner, "/me").await.1["treeExpandOnOpen"], true, "per person");
    // other fields of the profile leave it as it is
    assert_eq!(app.put(&member, "/me/profile", json!({"location": "Bern"})).await.0, 200);
    assert_eq!(app.get(&member, "/me").await.1["treeExpandOnOpen"], false);
    assert_eq!(app.put(&member, "/me/profile", json!({"treeExpandOnOpen": true})).await.0, 200);
    assert_eq!(app.get(&member, "/me").await.1["treeExpandOnOpen"], true);
}

#[tokio::test(flavor = "multi_thread")]
async fn page_open_mode() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (member, _) = app.user(&owner, "pia@acme.test", "member").await;
    let (_, me) = app.get(&member, "/me").await;
    assert_eq!((&me["pageOpenMode"], &me["workspace"]["defaultPageOpenMode"]), (&Value::Null, &json!("edit")), "pages open for editing, as before");
    // the workspace default (admins) …
    assert_eq!(app.put(&member, "/admin/workspace", json!({"defaultPageOpenMode": "read"})).await.0, 403);
    assert_eq!(app.put(&owner, "/admin/workspace", json!({"defaultPageOpenMode": "write"})).await.0, 400);
    let (st, ws) = app.put(&owner, "/admin/workspace", json!({"defaultPageOpenMode": "read"})).await;
    assert_eq!(st, 200, "{ws}");
    assert_eq!(app.get(&member, "/me").await.1["workspace"]["defaultPageOpenMode"], "read");
    // … and the person's own choice, which an empty value clears
    assert_eq!(app.put(&member, "/me/profile", json!({"pageOpenMode": "write"})).await.0, 400);
    assert_eq!(app.put(&member, "/me/profile", json!({"pageOpenMode": "edit"})).await.0, 200);
    assert_eq!(app.get(&member, "/me").await.1["pageOpenMode"], "edit");
    assert_eq!(app.get(&owner, "/me").await.1["pageOpenMode"], Value::Null, "per person");
    assert_eq!(app.put(&member, "/me/profile", json!({"pageOpenMode": ""})).await.0, 200);
    assert_eq!(app.get(&member, "/me").await.1["pageOpenMode"], Value::Null);
    assert_eq!(app.put(&owner, "/admin/workspace", json!({"defaultPageOpenMode": ""})).await.0, 200);
    assert_eq!(app.get(&member, "/me").await.1["workspace"]["defaultPageOpenMode"], "edit");
}

#[tokio::test(flavor = "multi_thread")]
async fn link_graph_backlinks_and_link_report() {
    let app = spawn().await;
    let owner = app.setup().await;
    let (member, _) = app.user(&owner, "lin@acme.test", "member").await;
    let (_, sp) = app.post(&owner, "/spaces", json!({"key": "LNK", "name": "Links"})).await;
    let home = sp["homePageId"].as_str().unwrap().to_string();
    let mk = |t: &'static str, parent: Option<String>| {
        let (app, owner) = (&app, &owner);
        async move { app.post(owner, "/pages", json!({"spaceKey": "LNK", "title": t, "parentId": parent})).await.1["id"].as_str().unwrap().to_string() }
    };
    let target = mk("Target", None).await;
    let linker = mk("Linker", None).await;
    let gone = mk("Gone", None).await;
    let secret = mk("Secret linker", None).await;
    let lonely = mk("Lonely", None).await;
    let parent = mk("Parent", None).await;
    let child = mk("Child", Some(parent.clone())).await;
    let md = format!(
        "See [the target](/pages/{target}#block-x) and [it again]({}/pages/{target}), [a page to come](/missing?space=LNK&title=Later%20page), [gone](/pages/{gone}), [myself](/pages/{linker}).",
        app.base
    );
    assert_eq!(app.put(&owner, &format!("/pages/{linker}/content"), json!({"markdown": md})).await.0, 200);
    app.put(&owner, &format!("/pages/{secret}/content"), json!({"markdown": format!("[target](/pages/{target}) [lonely? no](/pages/{parent})")})).await;
    let (_, me) = app.get(&owner, "/me").await;
    let owner_id = me["user"]["id"].as_str().unwrap().to_string();
    app.put(&owner, &format!("/pages/{secret}/restrictions"), json!({"restrictions": [{"kind": "view", "subjectType": "user", "subjectId": owner_id}]})).await;
    let children = json!({"type": "doc", "content": [{"type": "childPages", "attrs": {"depth": 1}}]});
    app.put(&owner, &format!("/pages/{parent}/content"), json!({"content": children})).await;
    app.put(&owner, &format!("/pages/{home}/content"), json!({"markdown": format!("[target](/pages/{target})")})).await;
    assert_eq!(app.delete(&owner, &format!("/pages/{gone}")).await, 204);

    // the owner sees both linking pages, the member only the one they may open
    let titles = |v: &Value, key: &str| -> Vec<String> { v[key].as_array().unwrap().iter().map(|r| r["title"].as_str().unwrap().to_string()).collect() };
    let mine = app
        .eventually(|| async {
            let (_, b) = app.get(&owner, &format!("/pages/{target}/backlinks")).await;
            (titles(&b, "pages").len() == 3).then_some(b)
        })
        .await;
    assert_eq!(titles(&mine, "pages"), ["Linker", "Links", "Secret linker"], "{mine}");
    assert_eq!(mine["pages"][0]["spaceKey"], "LNK");
    assert_eq!(mine["pages"][0]["via"], "link");
    let (_, theirs) = app.get(&member, &format!("/pages/{target}/backlinks")).await;
    assert_eq!(titles(&theirs, "pages"), ["Linker", "Links"]);
    assert_eq!(app.get(&member, &format!("/pages/{secret}/backlinks")).await.0, 404, "no backlinks of a page you can't open");
    // a link to itself doesn't count
    let (_, own) = app.get(&owner, &format!("/pages/{linker}/backlinks")).await;
    assert_eq!(own["pages"], json!([]));

    // broken links: the trashed page and the page that doesn't exist yet
    let r = app
        .eventually(|| async {
            let (st, r) = app.get(&member, "/spaces/LNK/link-report").await;
            assert_eq!(st, 200, "{r}");
            (titles(&r, "orphans") == ["Linker", "Lonely"]).then_some(r)
        })
        .await;
    let broken: Vec<(String, String, String)> = r["brokenLinks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| (b["pageTitle"].as_str().unwrap().into(), b["label"].as_str().unwrap().into(), b["problem"].as_str().unwrap().into()))
        .collect();
    assert_eq!(broken, [("Linker".into(), "a page to come".into(), "missing".into()), ("Linker".into(), "gone".into(), "trashed".into())], "{r}");
    assert_eq!(r["brokenLinks"][0]["missingTitle"], "Later page");
    // orphans: nobody links to them (the home page and pages listed by their parent don't count);
    // the secret page's link to Parent is a link all the same, but the member doesn't see the secret page
    let (_, r_owner) = app.get(&owner, "/spaces/LNK/link-report").await;
    assert_eq!(titles(&r_owner, "orphans"), ["Linker", "Lonely", "Secret linker"]);
    let _ = (&lonely, &child);

    // the page that was missing is created: the link now leads there
    let later = mk("Later page", None).await;
    let (_, b) = app.get(&member, &format!("/pages/{later}/backlinks")).await;
    assert_eq!(titles(&b, "pages"), ["Linker"]);
    let (_, r) = app.get(&member, "/spaces/LNK/link-report").await;
    assert_eq!(r["brokenLinks"].as_array().unwrap().len(), 1, "{r}");
    assert!(!titles(&r, "orphans").contains(&"Later page".to_string()));
    // restoring the trashed page fixes the other one
    app.post(&owner, &format!("/pages/{gone}/restore"), json!({})).await;
    let (_, r) = app.get(&member, "/spaces/LNK/link-report").await;
    assert_eq!(r["brokenLinks"], json!([]), "{r}");
    app.eventually(|| async { (app.get(&member, "/spaces/LNK/link-report").await.1["pending"] == 0).then_some(()) }).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn readable_addresses_survive_renames_and_moves() {
    let app = spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "PTH", "name": "Paths"})).await;
    app.post(&owner, "/spaces", json!({"key": "QA", "name": "Quality"})).await;
    let mk = |t: &'static str| {
        let (app, owner) = (&app, &owner);
        async move { app.post(owner, "/pages", json!({"spaceKey": "PTH", "title": t})).await.1["id"].as_str().unwrap().to_string() }
    };
    let slug = |id: String| {
        let (app, owner) = (&app, &owner);
        async move { app.get(owner, &format!("/pages/{id}")).await.1["slug"].clone() }
    };
    let resolve = |space: &'static str, q: String| {
        let (app, owner) = (&app, &owner);
        async move { app.get(owner, &format!("/resolve?space={space}&{q}")).await.1["pageId"].clone() }
    };
    let release = mk("Release Process").await;
    let dup = mk("release process").await;
    let runbook = mk("Runbook").await;
    let uni = mk("Übersicht: Café & Co. — 2026").await;
    assert_eq!(slug(release.clone()).await, "release-process");
    assert_eq!(slug(dup.clone()).await, Value::Null, "the older page has the address");
    assert_eq!(slug(uni.clone()).await, "übersicht-café-co-2026");
    assert_eq!(resolve("PTH", "slug=release-process".into()).await, release.as_str());
    assert_eq!(resolve("pth", "slug=%C3%9Cbersicht-caf%C3%A9-co-2026".into()).await, uni.as_str());
    // an exact title wins over the slug
    assert_eq!(resolve("PTH", "title=release%20process".into()).await, release.as_str(), "case-insensitive: the oldest");
    assert_eq!(resolve("PTH", "slug=nothing-here".into()).await, Value::Null);

    // renamed: the old address now belongs to the page that has that slug today
    app.patch(&owner, &format!("/pages/{release}"), json!({"title": "Shipping"})).await;
    assert_eq!(slug(release.clone()).await, "shipping");
    assert_eq!(slug(dup.clone()).await, "release-process");
    assert_eq!(resolve("PTH", "slug=release-process".into()).await, dup.as_str());
    // a former address nobody took over still leads to the page, also after a move
    app.patch(&owner, &format!("/pages/{runbook}"), json!({"title": "On-call runbook"})).await;
    assert_eq!(resolve("PTH", "slug=runbook".into()).await, runbook.as_str());
    assert_eq!(app.post(&owner, &format!("/pages/{runbook}/move"), json!({"spaceKey": "QA"})).await.0, 204);
    assert_eq!(resolve("PTH", "slug=on-call-runbook".into()).await, runbook.as_str());
    assert_eq!(resolve("QA", "slug=on-call-runbook".into()).await, runbook.as_str());
    // a renamed space key keeps working
    assert_eq!(app.patch(&owner, "/spaces/PTH", json!({"key": "PATHS"})).await.0, 200);
    assert_eq!(resolve("PTH", "slug=shipping".into()).await, release.as_str());
    // old Confluence addresses by title go through the same lookup
    let manual = app.no_redirects(Some(("owner@acme.test", "correct horse"))).await;
    let r = manual.get(format!("{}/display/PTH/Runbook", app.base)).send().await.unwrap();
    assert_eq!(r.headers()["location"], format!("/pages/{runbook}").as_str());

    // links by readable address count in the link graph
    let linker = app.post(&owner, "/pages", json!({"spaceKey": "PATHS", "title": "Index"})).await.1["id"].as_str().unwrap().to_string();
    let md = "[ship](/wiki/PATHS/shipping) [old name](/wiki/PTH/runbook) [nothing](/wiki/PATHS/no-such-page)";
    app.put(&owner, &format!("/pages/{linker}/content"), json!({"markdown": md})).await;
    let back = app
        .eventually(|| async {
            let (_, b) = app.get(&owner, &format!("/pages/{release}/backlinks")).await;
            (b["pages"].as_array().unwrap().len() == 1).then_some(b)
        })
        .await;
    assert_eq!(back["pages"][0]["title"], "Index");
    let (_, b) = app.get(&owner, &format!("/pages/{runbook}/backlinks")).await;
    assert_eq!(b["pages"][0]["title"], "Index", "{b}");
    let (_, r) = app.get(&owner, "/spaces/PATHS/link-report").await;
    let broken: Vec<&str> = r["brokenLinks"].as_array().unwrap().iter().map(|b| b["label"].as_str().unwrap()).collect();
    assert_eq!(broken, ["nothing"], "{r}");
}

#[tokio::test(flavor = "multi_thread")]
async fn search_matches_word_forms_typos_accents_and_cjk() {
    let app = spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "SRCH", "name": "Search"})).await;
    for (title, md) in [
        ("Deploying the gateway", "How we roll out releases to production."),
        ("Kubernetes upgrade", "Steps for the cluster."),
        ("Café menu", "Croissants and crème brûlée."),
        ("日本語の文書", "東京オフィスの手順"),
        ("Seitenübersicht", "Alle Seiten des Bereichs auf einen Blick."),
    ] {
        app.post(&owner, "/pages", json!({"spaceKey": "SRCH", "title": title, "markdown": md})).await;
    }
    let hits = |q: &'static str| {
        let (app, owner) = (&app, &owner);
        async move {
            let (_, r) = app.get(owner, &format!("/search?q={}", urlencode(q))).await;
            r.as_array().unwrap().iter().map(|h| h["title"].as_str().unwrap().to_string()).collect::<Vec<_>>()
        }
    };
    // all five indexed (they may land in different batches)
    app.eventually(|| async {
        let mut all = true;
        for q in ["cluster", "croissants", "東京", "Blick", "production"] {
            all &= hits(q).await.len() == 1;
        }
        all.then_some(())
    })
    .await;
    // word forms (English: the workspace has no other language yet)
    assert_eq!(hits("deployment").await, ["Deploying the gateway"]);
    assert_eq!(hits("release").await, ["Deploying the gateway"]);
    // typos in words the wiki doesn't contain, accents, the start of a word
    assert_eq!(hits("kubernetis").await, ["Kubernetes upgrade"]);
    assert_eq!(hits("upgarde kubernetes").await, ["Kubernetes upgrade"]);
    assert_eq!(hits("cafe creme").await, ["Café menu"]);
    assert_eq!(hits("kuber").await, ["Kubernetes upgrade"]);
    // a correctly spelled word doesn't drag in look-alikes
    assert_eq!(hits("steps").await, ["Kubernetes upgrade"]);
    // Chinese / Japanese text has no spaces between words
    assert_eq!(hits("日本語").await, ["日本語の文書"]);
    assert_eq!(hits("東京").await, ["日本語の文書"]);
    assert_eq!(hits("文書 日本").await, ["日本語の文書"]);
    // query syntax still works
    assert_eq!(hits("\"crème brûlée\"").await, ["Café menu"]);
    assert_eq!(hits("cluster OR croissants").await.len(), 2);

    // German as the workspace language: the index follows it (rebuilt in the background)
    assert_eq!(app.put(&owner, "/admin/workspace", json!({"defaultLanguage": "de"})).await.0, 200);
    app.eventually(|| async { (hits("Seite").await == ["Seitenübersicht"]).then_some(()) }).await;
    assert_eq!(hits("Bereich").await, ["Seitenübersicht"]);
    assert_eq!(hits("cluster").await, ["Kubernetes upgrade"], "everything is back in the index");
}

fn urlencode(s: &str) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn backup_and_restore_the_whole_installation() {
    let app = spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "BAK", "name": "Backed up"})).await;
    let (_, p) = app.post(&owner, "/pages", json!({"spaceKey": "BAK", "title": "Runbook", "markdown": "Restart the quasarbeacon service first."})).await;
    let page = p["id"].as_str().unwrap().to_string();
    app.patch(&owner, &format!("/pages/{page}"), json!({"title": "On-call runbook"})).await;
    app.post(&owner, &format!("/pages/{page}/comments"), json!({"text": "Checked last week"})).await;
    let pdf = b"%PDF-1.4 backup test file".to_vec();
    let form = reqwest::multipart::Form::new().part("file", reqwest::multipart::Part::bytes(pdf.clone()).file_name("checklist.pdf"));
    let att: Value = owner.post(app.url(&format!("/pages/{page}/attachments"))).multipart(form).send().await.unwrap().json().await.unwrap();
    let att = att[0]["id"].as_str().unwrap().to_string();

    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("wikicraft-backup.zip");
    let m = wikicraft::backup::backup(&app.state.config, &file).await.unwrap();
    assert_eq!(m.files, 1, "{m:?}");
    assert!(m.missing_files.is_empty());
    assert_eq!(m.tables.iter().find(|t| t.name == "pages").unwrap().rows, 2, "home page + runbook");
    assert!(m.tables.iter().any(|t| t.name == "page_paths" && t.rows == 1), "the former address travels along");

    // into a new database and a new file store
    let mut target = app.state.config.clone();
    target.database_url = common::empty_database().await;
    let data = tempfile::tempdir().unwrap();
    target.data_dir = data.path().to_path_buf();
    let r = wikicraft::backup::restore(&target, &file).await.unwrap();
    assert_eq!(r.rows, m.tables.iter().filter(|t| t.name != "_sqlx_migrations").map(|t| t.rows).sum::<i64>());
    assert_eq!(r.files, 1);
    let again = wikicraft::backup::restore(&target, &file).await.unwrap_err();
    assert!(again.to_string().contains("isn't empty"), "{again}");

    // the restored installation works: same people, pages, files, history and addresses
    let restored = common::spawn_with(|c| {
        c.database_url = target.database_url.clone();
        c.data_dir = target.data_dir.clone();
    })
    .await;
    let c = common::client();
    let r = c.post(restored.url("/auth/login")).json(&json!({"email": "owner@acme.test", "password": "correct horse"})).send().await.unwrap();
    assert_eq!(r.status(), 200);
    let (st, p) = restored.get(&c, &format!("/pages/{page}")).await;
    assert_eq!(st, 200);
    assert_eq!(p["title"], "On-call runbook");
    assert!(p["content"].to_string().contains("quasarbeacon"));
    let bytes = c.get(restored.url(&format!("/attachments/{att}/content"))).send().await.unwrap().bytes().await.unwrap();
    assert_eq!(bytes.as_ref(), pdf.as_slice());
    let (_, comments) = restored.get(&c, &format!("/pages/{page}/comments")).await;
    assert_eq!(comments.as_array().unwrap().len(), 1, "{comments}");
    assert_eq!(restored.get(&c, "/resolve?space=BAK&slug=runbook").await.1["pageId"], page.as_str());
    // the search index rebuilds itself from the restored pages
    restored
        .eventually(|| async {
            let (_, h) = restored.get(&c, "/search?q=quasarbeacon").await;
            (h.as_array().is_some_and(|a| a.len() == 1)).then_some(())
        })
        .await;
    // new rows don't collide with restored ones (sequences continue)
    let (st, _) = restored.post(&c, "/pages", json!({"spaceKey": "BAK", "title": "After the restore"})).await;
    assert_eq!(st, 201);
}

#[tokio::test(flavor = "multi_thread")]
async fn images_come_in_smaller_copies() {
    let app = spawn().await;
    let owner = app.setup().await;
    let (_, sp) = app.post(&owner, "/spaces", json!({"key": "IMG", "name": "Images"})).await;
    let home = sp["homePageId"].as_str().unwrap().to_string();
    let png = |w: u32, h: u32| {
        let img = image::RgbaImage::from_fn(w, h, |x, y| image::Rgba([(x % 251) as u8, (y % 241) as u8, ((x + y) % 239) as u8, 255]));
        let mut out = std::io::Cursor::new(Vec::new());
        img.write_to(&mut out, image::ImageFormat::Png).unwrap();
        out.into_inner()
    };
    let upload = |name: &'static str, data: Vec<u8>| {
        let (app, owner, home) = (&app, &owner, &home);
        async move {
            let form = reqwest::multipart::Form::new().part("file", reqwest::multipart::Part::bytes(data).file_name(name));
            let v: Value = owner.post(app.url(&format!("/pages/{home}/attachments"))).multipart(form).send().await.unwrap().json().await.unwrap();
            v[0]["id"].as_str().unwrap().to_string()
        }
    };
    let wide = upload("diagram.png", png(2400, 600)).await;
    let small = upload("icon.png", png(200, 200)).await;
    let fetch = |id: String, q: &'static str| {
        let (app, owner) = (&app, &owner);
        async move {
            let r = owner.get(app.url(&format!("/attachments/{id}/content{q}"))).send().await.unwrap();
            let status = r.status().as_u16();
            let mime = r.headers().get("content-type").map(|v| v.to_str().unwrap().to_string()).unwrap_or_default();
            (status, mime, r.bytes().await.unwrap())
        }
    };
    let (st, mime, body) = fetch(wide.clone(), "?w=640").await;
    assert_eq!((st, mime.as_str()), (200, "image/webp"));
    let img = image::load_from_memory(&body).unwrap();
    assert_eq!((img.width(), img.height()), (640, 160));
    // made once, then served from storage
    let (_, _, again) = fetch(wide.clone(), "?w=640").await;
    assert_eq!(again, body);
    let (_, mime, body) = fetch(wide.clone(), "?w=1920").await;
    assert_eq!(mime, "image/webp");
    assert_eq!(image::load_from_memory(&body).unwrap().width(), 1920);
    // narrow images, other widths and no width: the original
    for (id, q) in [(small.clone(), "?w=640"), (wide.clone(), "?w=500"), (wide.clone(), "")] {
        let (st, mime, body) = fetch(id, q).await;
        assert_eq!((st, mime.as_str()), (200, "image/png"), "{q}");
        assert_eq!(image::guess_format(&body).unwrap(), image::ImageFormat::Png);
    }
    // same access rules as the original
    let anon = common::client();
    assert_eq!(anon.get(app.url(&format!("/attachments/{wide}/content?w=640"))).send().await.unwrap().status(), 401);
}

#[tokio::test(flavor = "multi_thread")]
async fn files_answer_byte_ranges() {
    let app = spawn().await;
    let owner = app.setup().await;
    let (_, sp) = app.post(&owner, "/spaces", json!({"key": "MED", "name": "Media"})).await;
    let home = sp["homePageId"].as_str().unwrap().to_string();
    let data: Vec<u8> = (0..5000u32).map(|i| (i % 251) as u8).collect();
    let form = reqwest::multipart::Form::new().part("file", reqwest::multipart::Part::bytes(data.clone()).file_name("clip.mp4"));
    let v: Value = owner.post(app.url(&format!("/pages/{home}/attachments"))).multipart(form).send().await.unwrap().json().await.unwrap();
    let id = v[0]["id"].as_str().unwrap().to_string();
    let get = |range: Option<&'static str>| {
        let (app, owner, id) = (&app, &owner, &id);
        async move {
            let mut r = owner.get(app.url(&format!("/attachments/{id}/content")));
            if let Some(h) = range {
                r = r.header("range", h);
            }
            let r = r.send().await.unwrap();
            let h = |n: &str| r.headers().get(n).map(|v| v.to_str().unwrap().to_string());
            let (status, ctype, crange, accept) = (r.status().as_u16(), h("content-type"), h("content-range"), h("accept-ranges"));
            (status, ctype, crange, accept, r.bytes().await.unwrap().to_vec())
        }
    };
    let (st, ctype, _, accept, body) = get(None).await;
    assert_eq!((st, ctype.as_deref(), accept.as_deref(), body.len()), (200, Some("video/mp4"), Some("bytes"), 5000));
    let (st, _, crange, _, body) = get(Some("bytes=100-199")).await;
    assert_eq!((st, crange.as_deref()), (206, Some("bytes 100-199/5000")));
    assert_eq!(body, data[100..200]);
    let (st, _, crange, _, body) = get(Some("bytes=-10")).await;
    assert_eq!((st, crange.as_deref(), body.as_slice()), (206, Some("bytes 4990-4999/5000"), &data[4990..]));
    let (st, _, crange, _, _) = get(Some("bytes=9000-")).await;
    assert_eq!((st, crange.as_deref()), (416, Some("bytes */5000")));
}
