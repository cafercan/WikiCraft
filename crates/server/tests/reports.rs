//! Report queries behind Confluence's dynamic macros (contentbylabel, recently-updated,
//! page properties report, task report) — including permission filtering.

mod common;

use std::io::Read;

use serde_json::{Value, json};

fn props_doc(owner: &str, status: &str) -> Value {
    let row = |k: &str, v: &str| {
        json!({"type": "tableRow", "content": [
            {"type": "tableHeader", "content": [{"type": "paragraph", "content": [{"type": "text", "text": k}]}]},
            {"type": "tableCell", "content": [{"type": "paragraph", "content": [{"type": "text", "text": v}]}]}
        ]})
    };
    json!({"type": "doc", "content": [
        {"type": "table", "content": [row("Owner", owner), row("Status", status)]},
        {"type": "paragraph", "content": [{"type": "text", "text": "Details follow."}]}
    ]})
}

fn titles(v: &Value) -> Vec<String> {
    v.as_array().unwrap().iter().map(|p| p["title"].as_str().unwrap().to_string()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn report_macros_respect_labels_spaces_and_permissions() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (member, _) = app.user(&owner, "rita@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "PRJ", "name": "Projects"})).await;
    app.post(&owner, "/spaces", json!({"key": "OPS", "name": "Ops"})).await;

    let mut ids = std::collections::HashMap::new();
    for (space, title, labels, doc) in [
        ("PRJ", "Apollo", vec!["project", "active"], props_doc("Ann", "Green")),
        ("PRJ", "Borealis", vec!["project"], props_doc("Ben", "Amber")),
        ("OPS", "Cassini", vec!["project", "active"], props_doc("Cyd", "Red")),
        ("PRJ", "Unlabelled", vec![], props_doc("X", "Y")),
    ] {
        let (st, page) = app.post(&owner, "/pages", json!({"spaceKey": space, "title": title, "content": doc})).await;
        assert_eq!(st, 201);
        let id = page["id"].as_str().unwrap().to_string();
        app.put(&owner, &format!("/pages/{id}/labels"), json!({"labels": labels})).await;
        ids.insert(title, id);
    }
    // Cassini is restricted to the owner
    let (_, me) = app.get(&owner, "/me").await;
    let owner_id = me["user"]["id"].as_str().unwrap();
    let (st, _) = app
        .put(
            &owner,
            &format!("/pages/{}/restrictions", ids["Cassini"]),
            json!({"restrictions": [{"kind": "view", "subjectType": "user", "subjectId": owner_id}]}),
        )
        .await;
    assert_eq!(st, 204);

    // content by label: any label, all labels, space filter, permission filtering
    let (_, r) = app.get(&owner, "/reports/pages?labels=project&sort=title").await;
    assert_eq!(titles(&r), vec!["Apollo", "Borealis", "Cassini"]);
    let (_, r) = app.get(&member, "/reports/pages?labels=project&sort=title").await;
    assert_eq!(titles(&r), vec!["Apollo", "Borealis"], "restricted pages never show up");
    let (_, r) = app.get(&owner, "/reports/pages?labels=project,active&operator=all&sort=title").await;
    assert_eq!(titles(&r), vec!["Apollo", "Cassini"]);
    let (_, r) = app.get(&owner, "/reports/pages?labels=project&spaces=ops").await;
    assert_eq!(titles(&r), vec!["Cassini"]);
    assert_eq!(r[0]["labels"], json!(["active", "project"]));
    // recently updated: newest first, limited
    let (_, r) = app.get(&owner, "/reports/pages?spaces=PRJ&max=2").await;
    assert_eq!(r.as_array().unwrap().len(), 2);
    assert_eq!(r[0]["title"], "Unlabelled");

    // page properties report
    let (_, r) = app.get(&member, "/reports/properties?labels=project").await;
    assert_eq!(r["columns"], json!(["Owner", "Status"]));
    let rows = r["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    let apollo = rows.iter().find(|x| x["page"]["title"] == "Apollo").unwrap();
    assert_eq!(apollo["properties"]["Owner"], "Ann");
    assert_eq!(apollo["properties"]["Status"], "Green");
    // a limit cuts the rows, but the total says how many there are (that the reader can see)
    let (_, r) = app.get(&member, "/reports/properties?labels=project&max=1").await;
    assert_eq!((r["rows"].as_array().unwrap().len(), &r["total"]), (1, &json!(2)));
    let (_, r) = app.get(&member, "/reports/properties").await;
    assert_eq!(r["rows"].as_array().unwrap().len(), 0, "a properties report needs a label");

    // task report
    let task_doc = json!({"type": "doc", "content": [{"type": "taskList", "content": [
        {"type": "taskItem", "attrs": {"checked": false}, "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Draft budget"}]}]},
        {"type": "taskItem", "attrs": {"checked": true}, "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Kick-off"}]}]}
    ]}]});
    app.post(&owner, "/pages", json!({"spaceKey": "PRJ", "title": "Plan", "content": task_doc})).await;
    let (_, r) = app.get(&member, "/reports/tasks?spaces=PRJ").await;
    let texts: Vec<&str> = r.as_array().unwrap().iter().map(|t| t["text"].as_str().unwrap()).collect();
    assert_eq!(texts, vec!["Draft budget"]);
    let (_, r) = app.get(&member, "/reports/tasks?spaces=PRJ&status=all").await;
    assert_eq!(r.as_array().unwrap().len(), 2);
}

fn decisions_doc(items: &[(&str, &str)]) -> Value {
    json!({"type": "doc", "content": [
        {"type": "paragraph", "content": [{"type": "text", "text": "Notes"}]},
        {"type": "decisionList", "content": items.iter().map(|(text, state)| json!(
            {"type": "decisionItem", "attrs": {"state": state}, "content": [{"type": "paragraph", "content": [{"type": "text", "text": text}]}]}
        )).collect::<Vec<_>>()}
    ]})
}

#[tokio::test(flavor = "multi_thread")]
async fn decision_log_lists_decisions_people_can_see() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (member, _) = app.user(&owner, "dora@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "ARCH", "name": "Architecture", "defaultRole": "viewer"})).await;
    app.post(&owner, "/spaces", json!({"key": "OTHER", "name": "Other", "defaultRole": "viewer"})).await;
    let mk = |space: &'static str, title: &'static str, doc: Value| {
        let app = &app;
        let owner = &owner;
        async move { app.post(owner, "/pages", json!({"spaceKey": space, "title": title, "content": doc})).await.1["id"].as_str().unwrap().to_string() }
    };
    mk("ARCH", "Search backend", decisions_doc(&[("Use Postgres full-text search for several replicas", "DECIDED"), ("Index attachments?", "UNDECIDED")]))
        .await;
    let secret = mk("ARCH", "Vendor shortlist", decisions_doc(&[("Pick vendor B", "DECIDED")])).await;
    mk("ARCH", "No decisions", json!({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "decisionItem"}]}]})).await;
    mk("OTHER", "Elsewhere", decisions_doc(&[("Unrelated", "DECIDED")])).await;
    let (_, me) = app.get(&owner, "/me").await;
    let owner_id = me["user"]["id"].as_str().unwrap();
    app.put(&owner, &format!("/pages/{secret}/restrictions"), json!({"restrictions": [{"kind": "view", "subjectType": "user", "subjectId": owner_id}]})).await;

    let texts = |v: &Value| v.as_array().unwrap().iter().map(|d| d["text"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!(app.get(&owner, "/reports/decisions").await.0, 400, "a space is required");
    let (st, all) = app.get(&owner, "/reports/decisions?spaces=ARCH").await;
    assert_eq!(st, 200, "{all}");
    let mut t = texts(&all);
    t.sort();
    assert_eq!(t, vec!["Index attachments?", "Pick vendor B", "Use Postgres full-text search for several replicas"]);
    let (_, decided) = app.get(&member, "/reports/decisions?spaces=ARCH&status=decided").await;
    assert_eq!(texts(&decided), vec!["Use Postgres full-text search for several replicas"], "restricted page and undecided item left out");
    assert_eq!(decided[0]["pageTitle"], "Search backend");
}

#[tokio::test(flavor = "multi_thread")]
async fn typed_page_properties_panel_search_and_reports() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (member, member_id) = app.user(&owner, "rita@acme.test", "member").await;
    let (guest, guest_id) = app.user(&owner, "gus@acme.test", "guest").await;
    app.post(&owner, "/spaces", json!({"key": "PRJ", "name": "Projects"})).await;
    let mut ids = std::collections::HashMap::new();
    for title in ["Apollo", "Borealis", "Secret", "Plain"] {
        let (_, page) = app.post(&owner, "/pages", json!({"spaceKey": "PRJ", "title": title})).await;
        ids.insert(title, page["id"].as_str().unwrap().to_string());
    }
    let (_, me) = app.get(&owner, "/me").await;
    let owner_id = me["user"]["id"].as_str().unwrap().to_string();
    app.put(
        &owner,
        &format!("/pages/{}/restrictions", ids["Secret"]),
        json!({"restrictions": [{"kind": "view", "subjectType": "user", "subjectId": owner_id}]}),
    )
    .await;

    // every type, stored normalised
    let path = |t: &str| format!("/pages/{}/properties", ids[t]);
    let (st, r) = app
        .put(
            &owner,
            &path("Apollo"),
            json!({"properties": [
                {"key": "Status", "type": "select", "value": "Done"},
                {"key": "  Effort ", "type": "number", "value": "12"},
                {"key": "Due", "type": "date", "value": "2026-12-01"},
                {"key": "Lead", "type": "user", "value": member_id},
                {"key": "Spec", "type": "url", "value": "https://example.com/spec"},
                {"key": "Parent project", "type": "page", "value": ids["Secret"]},
                {"key": "Notes", "type": "text", "value": "kumquat harvest"},
                {"key": "Budget", "type": "number", "value": null}
            ]}),
        )
        .await;
    assert_eq!(st, 200, "{r}");
    let props = r["properties"].as_array().unwrap();
    assert_eq!(props.len(), 8);
    assert_eq!(props[1], json!({"key": "Effort", "type": "number", "value": 12, "label": null}));
    assert_eq!(props[3]["label"], "rita");
    assert_eq!(props[5]["label"], "Secret", "the owner sees the linked page's title");
    assert_eq!(props[7]["value"], Value::Null, "a property can be empty");

    // page view: the member sees the properties, but not the title of a page they can't open
    let (_, page) = app.get(&member, &format!("/pages/{}", ids["Apollo"])).await;
    let props = page["properties"].as_array().unwrap();
    assert_eq!(props[0]["value"], "Done");
    assert_eq!(props[5]["value"], ids["Secret"].as_str());
    assert_eq!(props[5]["label"], Value::Null);

    // validation
    for (bad, why) in [
        (json!([{"key": "X", "type": "colour", "value": "red"}]), "unknown type"),
        (json!([{"key": "X", "type": "number", "value": "lots"}]), "not a number"),
        (json!([{"key": "X", "type": "date", "value": "1.12.2026"}]), "not ISO"),
        (json!([{"key": "X", "type": "url", "value": "javascript:alert(1)"}]), "not a web address"),
        (json!([{"key": "X", "type": "user", "value": ids["Plain"]}]), "not a person"),
        (json!([{"key": "X", "type": "page", "value": owner_id}]), "not a page"),
        (json!([{"key": "X", "type": "text", "value": "a"}, {"key": "x", "type": "text", "value": "b"}]), "duplicate key"),
        (json!([{"key": " ", "type": "text", "value": "a"}]), "empty key"),
    ] {
        let (st, _) = app.put(&owner, &path("Borealis"), json!({ "properties": bad })).await;
        assert_eq!(st, 400, "{why}");
    }
    // the member can't link a page they can't see; the guest can't edit at all
    let (st, _) = app.put(&member, &path("Borealis"), json!({"properties": [{"key": "P", "type": "page", "value": ids["Secret"]}]})).await;
    assert_eq!(st, 400);
    let (st, _) = app.put(&guest, &path("Borealis"), json!({"properties": [{"key": "Status", "type": "select", "value": "Open"}]})).await;
    assert!(st == 403 || st == 404, "{st}");
    let (st, _) = app
        .put(
            &member,
            &path("Borealis"),
            json!({"properties": [{"key": "Status", "type": "select", "value": "Open"}, {"key": "Effort", "type": "number", "value": 2.5}]}),
        )
        .await;
    assert_eq!(st, 200);

    // searchable by value
    let hits = app
        .eventually(|| async {
            let (_, h) = app.get(&member, "/search?q=kumquat").await;
            (!h.as_array().unwrap().is_empty()).then_some(h)
        })
        .await;
    assert_eq!(hits[0]["title"], "Apollo");

    // suggestions for the space: most used names first, with their values
    let (_, keys) = app.get(&member, "/spaces/PRJ/properties").await;
    let status = keys.as_array().unwrap().iter().find(|k| k["key"] == "Status").unwrap();
    assert_eq!(status["type"], "select");
    assert_eq!(status["pages"], 2);
    assert_eq!(status["values"], json!(["Done", "Open"]));

    // properties report: pages with properties in a space, typed values first, then filters
    let (_, r) = app.get(&member, "/reports/properties?spaces=PRJ").await;
    let rows = r["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 2, "pages without properties are left out: {r}");
    assert_eq!(r["columns"][0], "Status");
    let apollo = rows.iter().find(|x| x["page"]["title"] == "Apollo").unwrap();
    assert_eq!(apollo["properties"]["Lead"], "rita");
    assert_eq!(apollo["properties"]["Parent project"], "", "hidden page title stays hidden");
    assert_eq!(apollo["values"]["Spec"]["type"], "url");
    let titles_where = |w: &'static str| {
        let app = &app;
        let member = &member;
        async move {
            let (_, r) = app.get(member, &format!("/reports/properties?spaces=PRJ&where={}", urlencode(w))).await;
            let mut t: Vec<String> = r["rows"].as_array().unwrap().iter().map(|x| x["page"]["title"].as_str().unwrap().to_string()).collect();
            t.sort();
            t
        }
    };
    assert_eq!(titles_where("Status = done").await, vec!["Apollo"]);
    assert_eq!(titles_where("Effort >= 3").await, vec!["Apollo"], "numbers compare as numbers (12 >= 3, 2.5 < 3)");
    assert_eq!(titles_where("Effort < 10; Status != Done").await, vec!["Borealis"]);
    assert_eq!(titles_where("Status = done | open").await, vec!["Apollo", "Borealis"], "one of several values");
    assert_eq!(titles_where("Due < 2027-01-01").await, vec!["Apollo"]);
    assert_eq!(titles_where("Lead ~ rit").await, vec!["Apollo"]);
    // only the pages below one page
    let (_, home) = app.post(&owner, "/pages", json!({"spaceKey": "PRJ", "title": "Projects"})).await;
    let home = home["id"].as_str().unwrap();
    let (_, sub) = app.post(&owner, "/pages", json!({"spaceKey": "PRJ", "title": "Cygnus", "parentId": home})).await;
    app.put(
        &owner,
        &format!("/pages/{}/properties", sub["id"].as_str().unwrap()),
        json!({"properties": [{"key": "Status", "type": "select", "value": "Open"}]}),
    )
    .await;
    let (_, r) = app.get(&member, &format!("/reports/properties?parent={home}")).await;
    let below: Vec<&str> = r["rows"].as_array().unwrap().iter().map(|x| x["page"]["title"].as_str().unwrap()).collect();
    assert_eq!(below, ["Cygnus"]);
    assert_eq!((&r["total"], &r["complete"]), (&json!(1), &json!(true)));

    // a restricted page below it is left out for people who can't see it, and rows say who may
    // edit their page: not people whom an edit restriction leaves out, or with a lower role
    let mut below_home = Vec::new();
    for (title, effort) in [("Draco", 10), ("Eridanus", 9)] {
        let (_, pg) = app.post(&owner, "/pages", json!({"spaceKey": "PRJ", "title": title, "parentId": home})).await;
        let id = pg["id"].as_str().unwrap().to_string();
        app.put(&owner, &format!("/pages/{id}/properties"), json!({"properties": [{"key": "Effort", "type": "number", "value": effort}]})).await;
        below_home.push(id);
    }
    let only_owner = |kind: &str| json!({"restrictions": [{"kind": kind, "subjectType": "user", "subjectId": owner_id}]});
    app.put(&owner, &format!("/pages/{}/restrictions", below_home[0]), only_owner("view")).await;
    app.put(&owner, &format!("/pages/{}/restrictions", below_home[1]), only_owner("edit")).await;
    let rows_for = |c: &reqwest::Client| {
        let (c, app, url) = (c.clone(), &app, format!("/reports/properties?sort=title&parent={home}"));
        async move {
            let (st, r) = app.get(&c, &url).await;
            assert_eq!(st, 200, "{r}");
            r["rows"]
                .as_array()
                .unwrap()
                .iter()
                .map(|x| (x["page"]["title"].as_str().unwrap().to_string(), x["canEdit"].as_bool().unwrap()))
                .collect::<Vec<_>>()
        }
    };
    let row = |title: &str, edit: bool| (title.to_string(), edit);
    assert_eq!(rows_for(&owner).await, [row("Cygnus", true), row("Draco", true), row("Eridanus", true)]);
    assert_eq!(rows_for(&member).await, [row("Cygnus", true), row("Eridanus", false)]);
    app.put(&owner, "/spaces/PRJ/permissions", json!({"grants": [{"subjectType": "user", "subjectId": guest_id, "role": "commenter"}]})).await;
    assert_eq!(rows_for(&guest).await, [row("Cygnus", false), row("Eridanus", false)]);
    // nothing below a page the reader can't see
    app.put(&owner, &format!("/pages/{home}/restrictions"), only_owner("view")).await;
    assert_eq!(rows_for(&member).await, []);
    app.put(&owner, &format!("/pages/{home}/restrictions"), json!({"restrictions": []})).await;

    // an export has the first view's order: numbers by their value, pages without one last
    let report = |params: Value| json!({"content": {"type": "doc", "content": [{"type": "macro", "attrs": {"name": "detailssummary", "params": params}}]}});
    let order = |xml: &str| {
        let mut found: Vec<(usize, &str)> = ["Cygnus", "Draco", "Eridanus"].into_iter().filter_map(|t| xml.find(&format!(">{t}<")).map(|at| (at, t))).collect();
        found.sort();
        found.into_iter().map(|(_, t)| t).collect::<Vec<_>>()
    };
    for (params, expected) in [
        (json!({"parent": "@self", "sortBy": "effort"}), ["Eridanus", "Draco", "Cygnus"]),
        (json!({"parent": "@self", "sortBy": "Effort", "reverseSort": "true"}), ["Draco", "Eridanus", "Cygnus"]),
        (json!({"parent": "@self"}), ["Cygnus", "Draco", "Eridanus"]),
        // rows that are equal in the first property are in the order of the next one
        (json!({"parent": "@self", "sortBy": "Nothing, Effort", "reverseSort": "false, true"}), ["Draco", "Eridanus", "Cygnus"]),
        (json!({"parent": "@self", "sortBy": "Nothing, @title", "reverseSort": "false, true"}), ["Eridanus", "Draco", "Cygnus"]),
        // the page shows one row at a time, a file has them all
        (json!({"parent": "@self", "pageSize": "1"}), ["Cygnus", "Draco", "Eridanus"]),
    ] {
        let (st, r) = app.put(&owner, &format!("/pages/{home}/content"), report(params)).await;
        assert_eq!(st, 200, "{r}");
        let docx = owner.get(app.url(&format!("/pages/{home}/export?format=docx"))).send().await.unwrap().bytes().await.unwrap();
        let mut xml = String::new();
        zip::ZipArchive::new(std::io::Cursor::new(docx.to_vec())).unwrap().by_name("word/document.xml").unwrap().read_to_string(&mut xml).unwrap();
        assert_eq!(order(&xml), expected);
    }

    // a grouped view keeps its groups together and has the property they are made of as a column
    let status = json!({"properties": [{"key": "Status", "type": "select", "value": "Done"}, {"key": "Effort", "type": "number", "value": 10}]});
    app.put(&owner, &format!("/pages/{}/properties", below_home[0]), status).await;
    for (params, expected) in [
        (json!({"parent": "@self", "group": "status", "layout": "table", "headings": "Effort"}), vec!["Draco", "Cygnus", "Eridanus"]),
        (json!({"parent": "@self", "group": "Status", "groupValues": "@none:gray, Open:red, Done:green!"}), vec!["Eridanus", "Cygnus", "Draco"]),
        (json!({"parent": "@self", "group": "Status", "groupHidden": "Open", "sortBy": "Effort"}), vec!["Draco", "Eridanus"]),
        (json!({"parent": "@self", "group": "Status", "groupHidden": "@none, Open"}), vec!["Draco"]),
        // the first property decides, not the last (that is Eridanus, Draco, Cygnus)
        (json!({"parent": "@self", "sortBy": "Status, Effort"}), vec!["Draco", "Cygnus", "Eridanus"]),
    ] {
        let (st, r) = app.put(&owner, &format!("/pages/{home}/content"), report(params)).await;
        assert_eq!(st, 200, "{r}");
        let docx = owner.get(app.url(&format!("/pages/{home}/export?format=docx"))).send().await.unwrap().bytes().await.unwrap();
        let mut xml = String::new();
        zip::ZipArchive::new(std::io::Cursor::new(docx.to_vec())).unwrap().by_name("word/document.xml").unwrap().read_to_string(&mut xml).unwrap();
        assert_eq!(order(&xml), expected);
        assert!(xml.contains(">Done<"), "{xml}");
    }

    // the totals of a table are its last row, over all rows it shows; a board has none
    for (params, expected) in [
        (json!({"parent": "@self", "headings": "Effort, Status", "totals": "effort:sum, status:filled, nothing:sum"}), Some(["Sum 19", "Filled in 2"])),
        (json!({"parent": "@self", "headings": "Effort, Status", "totals": "effort:average"}), Some(["Average 9.5", ""])),
        (
            json!({"parent": "@self", "group": "Status", "layout": "table", "groupHidden": "Done", "headings": "Effort", "totals": "effort:max, status:filled"}),
            Some(["", "Largest 9"]),
        ),
        (json!({"parent": "@self", "group": "Status", "headings": "Effort", "totals": "effort:sum"}), None),
        (json!({"parent": "@self", "headings": "Status", "totals": "effort:sum"}), None),
    ] {
        let (st, r) = app.put(&owner, &format!("/pages/{home}/content"), report(params.clone())).await;
        assert_eq!(st, 200, "{r}");
        let docx = owner.get(app.url(&format!("/pages/{home}/export?format=docx"))).send().await.unwrap().bytes().await.unwrap();
        let mut xml = String::new();
        zip::ZipArchive::new(std::io::Cursor::new(docx.to_vec())).unwrap().by_name("word/document.xml").unwrap().read_to_string(&mut xml).unwrap();
        let last: Vec<String> = xml
            .rsplit("<w:tr>")
            .next()
            .unwrap()
            .split("</w:tbl>")
            .next()
            .unwrap()
            .split("<w:tc>")
            .skip(1)
            .map(|c| c.split("<w:t ").nth(1).map(|t| t.split_once('>').unwrap().1.split("</w:t>").next().unwrap().to_string()).unwrap_or_default())
            .collect();
        match expected {
            Some([a, b]) => assert_eq!(last, ["", a, b], "{params}"),
            None => assert!(!last[0].is_empty() && !xml.contains("Sum "), "{params}: {last:?}"),
        }
        let pdf = owner.get(app.url(&format!("/pages/{home}/export?format=pdf"))).send().await.unwrap();
        assert_eq!(pdf.status(), 200);
    }

    // names of properties are the same in any case, also with other letters than those of English
    let (_, sizes) = app.post(&owner, "/pages", json!({"spaceKey": "PRJ", "title": "Sizes"})).await;
    let sizes = sizes["id"].as_str().unwrap();
    for (title, key, value) in [("Vela", "Ölçü", 5), ("Volans", "ÖLÇÜ", 7)] {
        let (_, pg) = app.post(&owner, "/pages", json!({"spaceKey": "PRJ", "title": title, "parentId": sizes})).await;
        let properties = json!({"properties": [{"key": key, "type": "number", "value": value}]});
        assert_eq!(app.put(&owner, &format!("/pages/{}/properties", pg["id"].as_str().unwrap()), properties).await.0, 200);
    }
    for params in [json!({"parent": "@self", "totals": "ölçü:sum"}), json!({"parent": "@self", "group": "ölçü", "headings": "Ölçü"})] {
        assert_eq!(app.put(&owner, &format!("/pages/{sizes}/content"), report(params.clone())).await.0, 200);
        let docx = owner.get(app.url(&format!("/pages/{sizes}/export?format=docx"))).send().await.unwrap().bytes().await.unwrap();
        let mut xml = String::new();
        zip::ZipArchive::new(std::io::Cursor::new(docx.to_vec())).unwrap().by_name("word/document.xml").unwrap().read_to_string(&mut xml).unwrap();
        assert!(xml.contains(">5<") && xml.contains(">7<"), "{params}");
        assert_eq!(xml.matches("<w:gridCol").count(), 2, "one column for both: {params}");
        assert_eq!(xml.contains("Sum 12"), params["totals"].is_string());
    }

    // a page with several labels is there once, in the first of its groups that is shown; values
    // that aren't in the saved order come before the pages without one, equal numbers written
    // differently stay apart, and a text is a list only if it is one on all pages
    let (_, groups) = app.post(&owner, "/pages", json!({"spaceKey": "PRJ", "title": "Groups"})).await;
    let groups = groups["id"].as_str().unwrap();
    let long = "A long sentence about a place, which no one who reads it would take for a list of several labels";
    // a name with a comma is one person, not two
    let (st, lee) =
        app.post(&owner, "/users", json!({"email": "lee@acme.test", "name": "Lee, Joanna", "password": "correct horse battery", "role": "member"})).await;
    assert_eq!(st, 201, "{lee}");
    let lee = lee["id"].as_str().unwrap();
    for (title, crew, pair, sprint, place) in [
        ("Lyra", vec!["Ann", "Ben"], json!([lee, member_id]), "Sprint 1", "Rome, Oslo"),
        ("Mensa", vec![], json!(null), "Sprint 01", "Bern"),
        ("Norma", vec!["Ben"], json!(member_id), "Sprint 1", long),
        ("Orion", vec!["Cara"], json!(guest_id), "Sprint 01", "Oslo"),
    ] {
        let (_, pg) = app.post(&owner, "/pages", json!({"spaceKey": "PRJ", "title": title, "parentId": groups})).await;
        let properties = json!({"properties": [
            {"key": "Crew", "type": "multiselect", "value": crew},
            {"key": "Pair", "type": "user", "value": pair},
            {"key": "Sprint", "type": "select", "value": sprint},
            {"key": "Place", "type": "text", "value": place},
        ]});
        let (st, r) = app.put(&owner, &format!("/pages/{}/properties", pg["id"].as_str().unwrap()), properties).await;
        assert_eq!(st, 200, "{r}");
    }
    for (group, values, hidden, expected) in [
        ("Crew", "Ann, Cara, Ben", "", vec!["Lyra", "Orion", "Norma", "Mensa"]),
        ("Crew", "Ann, Cara, Ben", "Ann", vec!["Orion", "Lyra", "Norma", "Mensa"]),
        ("Crew", "Cara, @none", "", vec!["Orion", "Lyra", "Norma", "Mensa"]),
        ("Crew", "@none, Cara", "", vec!["Mensa", "Orion", "Lyra", "Norma"]),
        ("Sprint", "", "", vec!["Mensa", "Orion", "Lyra", "Norma"]),
        ("Place", "Oslo", "", vec!["Orion", "Norma", "Mensa", "Lyra"]),
        ("Pair", "gus, rita", "", vec!["Orion", "Lyra", "Norma", "Mensa"]),
        ("Pair", "", "rita", vec!["Orion", "Lyra", "Mensa"]),
    ] {
        let params = json!({"parent": "@self", "group": group, "groupValues": values, "groupHidden": hidden, "headings": "Place, Sprint, Crew"});
        let (st, r) = app.put(&owner, &format!("/pages/{groups}/content"), report(params)).await;
        assert_eq!(st, 200, "{r}");
        let docx = owner.get(app.url(&format!("/pages/{groups}/export?format=docx"))).send().await.unwrap().bytes().await.unwrap();
        let mut xml = String::new();
        zip::ZipArchive::new(std::io::Cursor::new(docx.to_vec())).unwrap().by_name("word/document.xml").unwrap().read_to_string(&mut xml).unwrap();
        let found = |names: &[&'static str]| {
            let mut found: Vec<(usize, &str)> =
                names.iter().flat_map(|t| xml.match_indices(&format!(">{t}<")).map(|(at, _)| (at, *t)).collect::<Vec<_>>()).collect();
            found.sort();
            found.into_iter().map(|(_, t)| t).collect::<Vec<_>>()
        };
        assert_eq!(found(&["Lyra", "Mensa", "Norma", "Orion"]), expected, "{group}: {values}; without {hidden}");
        let mut columns = vec!["Page", "Place", "Sprint", "Crew"];
        columns.retain(|c| *c != group);
        columns.insert(1, group);
        assert_eq!(found(&["Page", "Place", "Sprint", "Crew", "Pair"]), columns);
    }

    // with a label, the Confluence-style report keeps working alongside typed properties
    app.put(&owner, &format!("/pages/{}/labels", ids["Borealis"]), json!({"labels": ["project"]})).await;
    let (_, r) = app.get(&member, "/reports/properties?labels=project").await;
    assert_eq!(r["rows"].as_array().unwrap().len(), 1);
    assert_eq!(r["rows"][0]["properties"]["Effort"], "2.5");

    // copies keep their properties
    let (st, copy) = app.post(&owner, &format!("/pages/{}/copy", ids["Apollo"]), json!({})).await;
    assert_eq!(st, 201, "{copy}");
    let (_, c) = app.get(&owner, &format!("/pages/{}/properties", copy["id"].as_str().unwrap())).await;
    assert_eq!(c["properties"].as_array().unwrap().len(), 8);
}

fn urlencode(s: &str) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn task_reports_filter_by_assignee_and_due_date() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (rita, rita_id) = app.user(&owner, "rita@acme.test", "member").await;
    let (_, me) = app.get(&owner, "/me").await;
    let owner_id = me["user"]["id"].as_str().unwrap().to_string();
    app.post(&owner, "/spaces", json!({"key": "PLAN", "name": "Planning"})).await;
    let task = |text: &str, who: &str, due: &str| {
        let mut c = vec![json!({"type": "text", "text": format!("{text} ")})];
        if !who.is_empty() {
            c.push(json!({"type": "mention", "attrs": {"id": who, "label": "x"}}));
        }
        if !due.is_empty() {
            c.push(json!({"type": "date", "attrs": {"date": due}}));
        }
        json!({"type": "taskItem", "attrs": {"checked": false}, "content": [{"type": "paragraph", "content": c}]})
    };
    let doc = json!({"type": "doc", "content": [{"type": "taskList", "content": [
        task("Book venue", &rita_id, "2026-12-01"),
        task("Order food", &rita_id, "2027-01-15"),
        task("Send invites", &owner_id, "2026-12-10"),
        task("Pick a date", "", ""),
    ]}]});
    let (st, _) = app.post(&owner, "/pages", json!({"spaceKey": "PLAN", "title": "Party", "content": doc})).await;
    assert_eq!(st, 201);
    let texts = |v: &Value| -> Vec<String> { v.as_array().unwrap().iter().map(|t| t["text"].as_str().unwrap().to_string()).collect() };

    let (_, r) = app.get(&owner, &format!("/reports/tasks?spaces=PLAN&assignees={rita_id}")).await;
    assert_eq!(texts(&r), vec!["Book venue", "Order food"]);
    let (_, r) = app.get(&rita, "/reports/tasks?spaces=PLAN&assignees=me").await;
    assert_eq!(texts(&r), vec!["Book venue", "Order food"], "me = the reader");
    let (_, r) = app.get(&owner, "/reports/tasks?spaces=PLAN&dueFrom=2026-12-05&dueTo=31-12-2026").await;
    assert_eq!(texts(&r), vec!["Send invites"], "Confluence's dd-MM-yyyy works too");
    let (_, r) = app.get(&owner, "/reports/tasks?spaces=PLAN&assignees=unknown-confluence-key").await;
    assert_eq!(r, json!([]), "unknown people match nothing");
    assert_eq!(app.get(&owner, "/reports/tasks?spaces=PLAN&dueFrom=soon").await.0, 400);
    // imported Confluence user keys map to the imported accounts
    sqlx::query("UPDATE users SET external_ref = 'confluence:ff8080817b' WHERE id = $1::uuid").bind(&rita_id).execute(&app.state.db).await.unwrap();
    let (_, r) = app.get(&owner, "/reports/tasks?spaces=PLAN&assignees=ff8080817b").await;
    assert_eq!(texts(&r), vec!["Book venue", "Order food"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn cql_queries() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (ann, ann_id) = app.user(&owner, "ann@acme.test", "member").await;
    let (_, me) = app.get(&owner, "/me").await;
    let owner_id = me["user"]["id"].as_str().unwrap().to_string();
    let (_, eng) = app.post(&owner, "/spaces", json!({"key": "ENG", "name": "Engineering"})).await;
    app.post(&owner, "/spaces", json!({"key": "OPS", "name": "Operations"})).await;
    let eng_home = eng["homePageId"].as_str().unwrap().to_string();
    let mk = |c: &reqwest::Client, body: Value| {
        let c = c.clone();
        let app = &app;
        async move {
            let (st, p) = app.post(&c, "/pages", body).await;
            assert_eq!(st, 201, "{p}");
            p["id"].as_str().unwrap().to_string()
        }
    };
    let runbook =
        mk(&owner, json!({"spaceKey": "ENG", "parentId": eng_home, "title": "Database runbook", "markdown": "Restart the kumquat service first."})).await;
    let deep = mk(&owner, json!({"spaceKey": "ENG", "parentId": runbook, "title": "Failover steps", "markdown": "Promote the replica."})).await;
    let annpage = mk(&ann, json!({"spaceKey": "ENG", "title": "Ann's notes"})).await;
    let mention = json!({"type": "doc", "content": [{"type": "paragraph", "content": [
        {"type": "text", "text": "Ping "}, {"type": "mention", "attrs": {"id": owner_id, "label": "Owner"}}, {"type": "text", "text": " about it."}
    ]}]});
    assert_eq!(app.put(&ann, &format!("/pages/{annpage}/content"), json!({ "content": mention })).await.0, 200);
    mk(&owner, json!({"spaceKey": "ENG", "title": "Release blog", "kind": "blog"})).await;
    let ops = mk(&owner, json!({"spaceKey": "OPS", "title": "On-call rota", "markdown": "Weekly rotation."})).await;
    let secret = mk(&owner, json!({"spaceKey": "OPS", "title": "Secret runbook", "markdown": "kumquat password"})).await;
    for (id, labels) in [(&runbook, vec!["runbook", "db"]), (&deep, vec!["runbook"]), (&ops, vec!["on-call"]), (&secret, vec!["runbook"])] {
        assert_eq!(app.put(&owner, &format!("/pages/{id}/labels"), json!({ "labels": labels })).await.0, 200);
    }
    app.put(&owner, &format!("/pages/{secret}/restrictions"), json!({"restrictions": [{"kind": "view", "subjectType": "user", "subjectId": owner_id}]})).await;
    app.put(
        &owner,
        &format!("/pages/{ops}/properties"),
        json!({"properties": [{"key": "Status", "type": "select", "value": "Active"}, {"key": "Effort", "type": "number", "value": "8"}]}),
    )
    .await;
    app.put(&ann, &format!("/pages/{runbook}/favorite"), json!({})).await;
    sqlx::query("UPDATE pages SET updated_at = now() - interval '90 days' WHERE id = $1")
        .bind(uuid::Uuid::parse_str(&ops).unwrap())
        .execute(&app.state.db)
        .await
        .unwrap();

    let q = |c: reqwest::Client, cql: &str| {
        let url = format!("/cql?cql={}&space=ENG", urlencode(cql));
        let app = &app;
        async move {
            let (st, v) = app.get(&c, &url).await;
            assert_eq!(st, 200, "{v}");
            let mut t = titles(&v);
            t.sort();
            t
        }
    };
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    // labels, spaces, permissions: ann never sees the restricted page
    assert_eq!(q(ann.clone(), "label = runbook").await, s(&["Database runbook", "Failover steps"]));
    assert_eq!(q(owner.clone(), "label = runbook").await, s(&["Database runbook", "Failover steps", "Secret runbook"]));
    assert_eq!(q(ann.clone(), "label in (runbook, on-call) and space = OPS").await, s(&["On-call rota"]));
    assert_eq!(q(ann.clone(), "label = runbook and not label = db").await, s(&["Failover steps"]));
    assert_eq!(q(ann.clone(), "space = currentSpace() and type = blogpost").await, s(&["Release blog"]));
    // text, title wildcards, people, mentions, favourites, ancestors, properties, dates
    assert_eq!(q(ann.clone(), "text ~ kumquat").await, s(&["Database runbook"]));
    assert_eq!(q(ann.clone(), "title ~ \"*runbook\"").await, s(&["Database runbook"]));
    assert_eq!(q(ann.clone(), "creator = currentUser()").await, s(&["Ann's notes"]));
    assert_eq!(q(ann.clone(), "creator = \"ann@acme.test\" or contributor = Ann").await, s(&["Ann's notes"]));
    assert_eq!(q(ann.clone(), &format!("mention = {owner_id}")).await, s(&["Ann's notes"]));
    assert_eq!(q(ann.clone(), "favourite = currentUser()").await, s(&["Database runbook"]));
    assert_eq!(q(ann.clone(), &format!("ancestor = {runbook}")).await, s(&["Failover steps"]));
    assert_eq!(q(ann.clone(), &format!("parent = {eng_home} and id != {annpage}")).await, s(&["Database runbook"]));
    assert_eq!(q(ann.clone(), "property[Status] = active and property[Effort] >= 5").await, s(&["On-call rota"]));
    assert_eq!(q(ann.clone(), "space = OPS and lastModified < now(\"-30d\")").await, s(&["On-call rota"]));
    assert!(!q(ann.clone(), "lastModified >= startOfDay()").await.contains(&"On-call rota".to_string()));
    // order by
    let (_, v) = app.get(&ann, &format!("/cql?cql={}", urlencode("space = ENG and type = page order by title desc"))).await;
    assert_eq!(titles(&v)[..2], s(&["Failover steps", "Engineering"])[..], "{v}");
    // values are never SQL
    assert!(q(ann.clone(), "title = \"x' OR 1=1 --\"").await.is_empty());
    // mistakes come back as 400 with a message
    let (st, e) = app.get(&ann, &format!("/cql?cql={}", urlencode("colour = red"))).await;
    assert_eq!(st, 400);
    assert!(e["message"].as_str().unwrap_or_default().contains("unknown field"), "{e}");
    // anonymous callers of a private wiki get nothing
    let (_, v) = app.get(&common::client(), &format!("/cql?cql={}", urlencode("label = runbook"))).await;
    assert!(v.as_array().map(|a| a.is_empty()).unwrap_or(true), "{v}");

    // the content-by-label report runs CQL; an unreadable query falls back to its labels
    let (_, v) = app.get(&ann, &format!("/reports/pages?cql={}&space=ENG&sort=title", urlencode("label = runbook and ancestor = currentSpace()"))).await;
    assert!(v.as_array().is_some(), "{v}");
    let (_, v) = app.get(&ann, &format!("/reports/pages?cql={}&space=ENG&sort=title", urlencode(&format!("label = runbook and ancestor = {runbook}")))).await;
    assert_eq!(titles(&v), s(&["Failover steps"]));
    let (_, v) = app.get(&ann, &format!("/reports/pages?cql={}&labels=db&sort=title", urlencode("label = db and macro = whatever"))).await;
    assert_eq!(titles(&v), s(&["Database runbook"]));
    let _ = ann_id;
}

/// A property with several labels: stored as a list, found and filtered by each of them.
#[tokio::test(flavor = "multi_thread")]
async fn multi_select_properties() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "PRJ", "name": "Projects"})).await;
    let mut ids = std::collections::HashMap::new();
    for title in ["Apollo", "Borealis", "Cassini"] {
        let (_, page) = app.post(&owner, "/pages", json!({"spaceKey": "PRJ", "title": title})).await;
        ids.insert(title, page["id"].as_str().unwrap().to_string());
    }
    let team = |title: &str, value: Value| {
        let path = format!("/pages/{}/properties", ids[title]);
        let (app, owner) = (&app, &owner);
        async move { app.put(owner, &path, json!({"properties": [{"key": "Team", "type": "multiselect", "value": value}]})).await }
    };

    // a list or its text; no blanks, no label twice
    let (st, r) = team("Apollo", json!(["Joanna  Lee", " ben ", "BEN", ""])).await;
    assert_eq!(st, 200, "{r}");
    assert_eq!(r["properties"][0], json!({"key": "Team", "type": "multiselect", "value": ["Joanna Lee", "ben"], "label": null}));
    let (_, r) = team("Borealis", json!("Ben, Cyd,")).await;
    assert_eq!(r["properties"][0]["value"], json!(["Ben", "Cyd"]));
    for empty in [json!([]), json!([" "]), json!(""), json!(null)] {
        let (st, r) = team("Cassini", empty).await;
        assert_eq!((st, &r["properties"][0]["value"]), (200, &Value::Null));
    }
    for (bad, why) in [(json!([1]), "not a label"), (json!({"a": "b"}), "not a list"), (json!(["x".repeat(201)]), "a long label")] {
        assert_eq!(team("Cassini", bad).await.0, 400, "{why}");
    }
    let (st, _) = app
        .put(&owner, &format!("/pages/{}/properties", ids["Cassini"]), json!({"properties": [{"key": "Status", "type": "select", "value": ["a", "b"]}]}))
        .await;
    assert_eq!(st, 400, "other types take one value");
    team("Cassini", json!(["Dee"])).await;

    // suggestions are the labels, not their combinations
    let (_, keys) = app.get(&owner, "/spaces/PRJ/properties").await;
    assert_eq!(keys[0]["type"], "multiselect");
    let mut labels: Vec<String> = keys[0]["values"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_lowercase()).collect();
    labels.sort();
    labels.dedup();
    assert_eq!(labels, ["ben", "cyd", "dee", "joanna lee"]);

    // report filters and CQL: `=` is "has this label"
    let titles = |rows: &Value, title: fn(&Value) -> &Value| {
        let mut t: Vec<String> = rows.as_array().unwrap().iter().map(|r| title(r).as_str().unwrap().to_string()).collect();
        t.sort();
        t
    };
    for (filter, want) in [
        ("Team = ben", vec!["Apollo", "Borealis"]),
        ("Team = anna", vec![]),
        ("Team ~ anna", vec!["Apollo"]),
        ("Team != Ben", vec!["Cassini"]),
        ("Team = Ben; Team = Cyd", vec!["Borealis"]),
        ("Team = Ben, Cyd", vec!["Borealis"]),
    ] {
        let (_, r) = app.get(&owner, &format!("/reports/properties?spaces=PRJ&where={}", urlencode(filter))).await;
        assert_eq!(titles(&r["rows"], |r| &r["page"]["title"]), want, "{filter}");
    }
    let (_, r) = app.get(&owner, "/reports/properties?spaces=PRJ").await;
    let apollo = r["rows"].as_array().unwrap().iter().find(|x| x["page"]["title"] == "Apollo").unwrap();
    assert_eq!(apollo["properties"]["Team"], "Joanna Lee, ben");
    assert_eq!(apollo["values"]["Team"]["value"], json!(["Joanna Lee", "ben"]));
    for (cql, want) in [
        ("property[Team] = Ben", vec!["Apollo", "Borealis"]),
        ("property[Team] in (cyd, dee)", vec!["Borealis", "Cassini"]),
        ("property[Team] = anna", vec![]),
        ("property[Team] ~ anna", vec!["Apollo"]),
    ] {
        let (st, r) = app.get(&owner, &format!("/reports/pages?cql={}", urlencode(cql))).await;
        assert_eq!(st, 200, "{r}");
        let rows = if r.is_array() { &r } else { &r["pages"] };
        assert_eq!(titles(rows, |r| &r["title"]), want, "{cql}");
    }
}

/// A person property with several people: found, filtered and grouped by each of them.
#[tokio::test(flavor = "multi_thread")]
async fn properties_with_several_people() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (_, rita) = app.user(&owner, "rita@acme.test", "member").await;
    let (_, ben) = app.user(&owner, "ben@acme.test", "member").await;
    let lee = json!({"email": "lee@acme.test", "name": "Lee, Joanna", "password": "correct horse battery", "role": "member"});
    let (st, lee) = app.post(&owner, "/users", lee).await;
    assert_eq!(st, 201, "{lee}");
    app.post(&owner, "/spaces", json!({"key": "PRJ", "name": "Projects"})).await;
    let mut ids = std::collections::HashMap::new();
    for title in ["Apollo", "Borealis", "Cassini"] {
        let (_, page) = app.post(&owner, "/pages", json!({"spaceKey": "PRJ", "title": title})).await;
        ids.insert(title, page["id"].as_str().unwrap().to_string());
    }
    let crew = |title: &str, value: Value| {
        let path = format!("/pages/{}/properties", ids[title]);
        let (app, owner) = (&app, &owner);
        async move { app.put(owner, &path, json!({"properties": [{"key": "Crew", "type": "user", "value": value}]})).await }
    };

    // in the order given, nobody twice
    let (st, r) = crew("Apollo", json!([rita, ben, rita])).await;
    assert_eq!(st, 200, "{r}");
    assert_eq!(r["properties"][0], json!({"key": "Crew", "type": "user", "value": [rita, ben], "label": "rita, ben", "people": ["rita", "ben"]}));
    // one person is the same in a list and alone
    for one in [json!([ben]), json!(ben)] {
        let (_, r) = crew("Borealis", one).await;
        assert_eq!(r["properties"][0], json!({"key": "Crew", "type": "user", "value": ben, "label": "ben"}));
    }
    let (st, r) = crew("Cassini", json!([])).await;
    assert_eq!((st, &r["properties"][0]["value"]), (200, &Value::Null));
    for (bad, why) in [(json!([ben, ids["Apollo"]]), "not a person"), (json!(["ben"]), "a name"), (json!([1]), "a number"), (json!(vec![&ben; 51]), "too many")]
    {
        assert_eq!(crew("Cassini", bad).await.0, 400, "{why}");
    }

    crew("Cassini", json!([lee["id"], rita])).await;

    let titles = |rows: &Value, title: fn(&Value) -> &Value| {
        let mut t: Vec<String> = rows.as_array().unwrap().iter().map(|r| title(r).as_str().unwrap().to_string()).collect();
        t.sort();
        t
    };
    for (filter, want) in [
        ("Crew = Ben", vec!["Apollo", "Borealis"]),
        ("Crew = rita", vec!["Apollo", "Cassini"]),
        ("Crew != rita", vec!["Borealis"]),
        ("Crew = rit", vec![]),
        ("Crew = Lee, Joanna", vec!["Cassini"]),
        ("Crew = Joanna", vec![]),
    ] {
        let (_, r) = app.get(&owner, &format!("/reports/properties?spaces=PRJ&where={}", urlencode(filter))).await;
        assert_eq!(titles(&r["rows"], |r| &r["page"]["title"]), want, "{filter}");
    }
    let (_, r) = app.get(&owner, "/reports/properties?spaces=PRJ").await;
    let apollo = r["rows"].as_array().unwrap().iter().find(|x| x["page"]["title"] == "Apollo").unwrap();
    assert_eq!(apollo["properties"]["Crew"], "rita, ben");
    for (cql, want) in [
        ("property[Crew] = ben", vec!["Apollo", "Borealis"]),
        ("property[Crew] in (rita)", vec!["Apollo", "Cassini"]),
        ("property[Crew] = \"Lee, Joanna\"", vec!["Cassini"]),
        ("property[Crew] = joanna", vec![]),
    ] {
        let (st, r) = app.get(&owner, &format!("/reports/pages?cql={}", urlencode(cql))).await;
        assert_eq!(st, 200, "{r}");
        let rows = if r.is_array() { &r } else { &r["pages"] };
        assert_eq!(titles(rows, |r| &r["title"]), want, "{cql}");
    }
}

/// A file property holds attachments of its page: found by each of them, without deleted ones,
/// and a copy of the page has its own.
#[tokio::test(flavor = "multi_thread")]
async fn file_properties() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "PRJ", "name": "Projects"})).await;
    let mut ids = std::collections::HashMap::new();
    for title in ["Apollo", "Borealis"] {
        let (_, page) = app.post(&owner, "/pages", json!({"spaceKey": "PRJ", "title": title})).await;
        ids.insert(title, page["id"].as_str().unwrap().to_string());
    }
    let upload = |title: &str, name: &'static str| {
        let url = app.url(&format!("/pages/{}/attachments", ids[title]));
        let owner = &owner;
        async move {
            let form = reqwest::multipart::Form::new().part("file", reqwest::multipart::Part::bytes(name.as_bytes().to_vec()).file_name(name));
            let rows: Value = owner.post(url).multipart(form).send().await.unwrap().json().await.unwrap();
            rows[0]["id"].as_str().unwrap().to_string()
        }
    };
    let plan = upload("Apollo", "Plan, final.pdf").await;
    let photo = upload("Apollo", "photo.png").await;
    let foreign = upload("Borealis", "other.txt").await;
    let path = |page: &str| format!("/pages/{page}/properties");
    let papers =
        |value: Value| json!({"properties": [{"key": "Papers", "type": "file", "value": value}, {"key": "Status", "type": "select", "value": "Open"}]});

    let (st, r) = app.put(&owner, &path(&ids["Apollo"]), papers(json!([photo, plan, photo]))).await;
    assert_eq!(st, 200, "{r}");
    let file = |id: &str, name: &str, kind: &str| json!({"id": id, "filename": name, "mediaType": kind});
    let want = json!([file(&photo, "photo.png", "image/png"), file(&plan, "Plan, final.pdf", "application/pdf")]);
    assert_eq!((&r["properties"][0]["value"], &r["properties"][0]["files"]), (&json!([photo, plan]), &want));
    for (bad, why) in [(json!([foreign]), "of another page"), (json!(["photo.png"]), "a name"), (json!([1]), "a number"), (json!({}), "no list")] {
        let (st, _) = app.put(&owner, &path(&ids["Apollo"]), papers(bad)).await;
        assert_eq!(st, 400, "{why}");
    }
    for empty in [json!(null), json!([])] {
        let (st, r) = app.put(&owner, &path(&ids["Borealis"]), papers(empty)).await;
        assert_eq!((st, &r["properties"][0]["value"]), (200, &Value::Null));
    }

    // reports and CQL: each of the files, whole names only
    for (name, want) in [("photo.png", 1), ("Plan, final.pdf", 1), ("Plan", 0), ("final.pdf", 0)] {
        let (_, r) = app.get(&owner, &format!("/reports/properties?spaces=PRJ&where={}", urlencode(&format!("Papers = {name}")))).await;
        assert_eq!(r["rows"].as_array().unwrap().len(), want, "{name}: {r}");
        let (st, r) = app.get(&owner, &format!("/reports/pages?cql={}", urlencode(&format!("property[Papers] = \"{name}\"")))).await;
        assert_eq!(st, 200, "{r}");
        let rows = if r.is_array() { &r } else { &r["pages"] };
        assert_eq!(rows.as_array().unwrap().len(), want, "{name}: {r}");
    }

    // renaming a file: the property, filters and the download follow
    let file_url = format!("/attachments/{photo}");
    let (reader, _) = app.user(&owner, "rita@acme.test", "guest").await;
    assert!(app.patch(&reader, &file_url, json!({"filename": "x.png"})).await.0 >= 403, "not for others");
    assert_eq!(app.patch(&owner, &file_url, json!({"filename": " "})).await.0, 400);
    assert_eq!(app.patch(&owner, &file_url, json!({"filename": "Plan, final.pdf"})).await.0, 409);
    assert_eq!(app.patch(&owner, &format!("/attachments/{}", ids["Apollo"]), json!({"filename": "x.png"})).await.0, 404);
    let (st, r) = app.patch(&owner, &file_url, json!({"filename": "../front view.png"})).await;
    assert_eq!((st, &r["filename"]), (200, &json!("front view.png")));
    let (_, r) = app.get(&owner, &path(&ids["Apollo"])).await;
    assert_eq!(r["properties"][0]["files"][0]["filename"], "front view.png");
    let (_, r) = app.get(&owner, "/reports/properties?spaces=PRJ&where=Papers%20%3D%20front%20view.png").await;
    assert_eq!(r["rows"].as_array().unwrap().len(), 1, "{r}");
    let got = owner.get(app.url(&format!("{file_url}/content"))).send().await.unwrap();
    assert!(got.headers()["content-disposition"].to_str().unwrap().contains("front%20view.png"));
    let (_, board) = app.post(&owner, "/pages", json!({"spaceKey": "PRJ", "title": "Board", "kind": "whiteboard"})).await;
    let form = reqwest::multipart::Form::new().part("file", reqwest::multipart::Part::bytes(b"x".to_vec()).file_name("shape.txt"));
    let rows: Value =
        owner.post(app.url(&format!("/pages/{}/attachments", board["id"].as_str().unwrap()))).multipart(form).send().await.unwrap().json().await.unwrap();
    assert_eq!(app.patch(&owner, &format!("/attachments/{}", rows[0]["id"].as_str().unwrap()), json!({"filename": "y.txt"})).await.0, 400);

    // copies: with attachments they have their own, without them none
    for with in [true, false] {
        let (st, copy) = app.post(&owner, &format!("/pages/{}/copy", ids["Apollo"]), json!({"includeAttachments": with})).await;
        assert_eq!(st, 201, "{copy}");
        let copy = copy["id"].as_str().unwrap();
        let (_, c) = app.get(&owner, &path(copy)).await;
        let (_, own) = app.get(&owner, &format!("/pages/{copy}/attachments")).await;
        let own: Vec<&Value> = own.as_array().unwrap().iter().map(|a| &a["id"]).collect();
        let files: Vec<&Value> = c["properties"][0]["files"].as_array().map(|f| f.iter().map(|f| &f["id"]).collect()).unwrap_or_default();
        assert_eq!(files.len(), if with { 2 } else { 0 }, "{c}");
        assert!(files.iter().all(|f| own.contains(f) && **f != json!(photo) && **f != json!(plan)), "{c}");
        assert_eq!(c["properties"][0]["value"].is_null(), !with);
    }

    // a deleted file leaves the property, and a page view from before can still save
    assert_eq!(owner.delete(app.url(&format!("/attachments/{photo}"))).send().await.unwrap().status(), 204);
    let (_, r) = app.get(&owner, &path(&ids["Apollo"])).await;
    assert_eq!(r["properties"][0]["value"], json!([plan]));
    let (st, r) = app.put(&owner, &path(&ids["Apollo"]), papers(json!([photo, plan]))).await;
    assert_eq!((st, &r["properties"][0]["value"]), (200, &json!([plan])));
}

/// The values of select and multi-select properties: coloured, renamed and removed for a space.
#[tokio::test(flavor = "multi_thread")]
async fn property_options() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (_, me) = app.get(&owner, "/me").await;
    let owner_id = me["user"]["id"].as_str().unwrap().to_string();
    let (editor, editor_id) = app.user(&owner, "eda@acme.test", "member").await;
    let (viewer, viewer_id) = app.user(&owner, "vic@acme.test", "member").await;
    for key in ["PRJ", "OPS"] {
        app.post(&owner, "/spaces", json!({"key": key, "name": key, "defaultRole": "none"})).await;
        let grants = json!([{"subjectType": "user", "subjectId": owner_id, "role": "admin"}, {"subjectType": "user", "subjectId": editor_id, "role": "editor"},
            {"subjectType": "user", "subjectId": viewer_id, "role": "viewer"}]);
        let (st, r) = app.put(&owner, &format!("/spaces/{key}/permissions"), json!({"defaultRole": "none", "grants": grants})).await;
        assert!(st < 300, "{r}");
    }
    let mut ids = std::collections::HashMap::new();
    for (space, title, status, tags) in [
        ("PRJ", "Apollo", "In progress", json!(["CO", "H2"])),
        ("PRJ", "Borealis", "in progress", json!(["H2", "co", "O2"])),
        ("PRJ", "Cassini", "Done", json!(["O2"])),
        ("PRJ", "Locked", "In progress", json!(["CO"])),
        ("PRJ", "Secret", "In progress", json!(["CO"])),
        ("PRJ", "Old", "In progress", json!(["CO"])),
        ("OPS", "Other", "In progress", json!(["CO"])),
    ] {
        let (_, page) = app.post(&owner, "/pages", json!({"spaceKey": space, "title": title})).await;
        let id = page["id"].as_str().unwrap().to_string();
        let props = json!({"properties": [{"key": "Status", "type": "select", "value": status}, {"key": "Gas", "type": "multiselect", "value": tags},
            {"key": "Note", "type": "text", "value": "In progress"}]});
        assert_eq!(app.put(&owner, &format!("/pages/{id}/properties"), props).await.0, 200);
        ids.insert(title, id);
    }
    for (title, kind) in [("Locked", "edit"), ("Secret", "view")] {
        let only = json!({"restrictions": [{"kind": kind, "subjectType": "user", "subjectId": owner_id}]});
        let (st, r) = app.put(&owner, &format!("/pages/{}/restrictions", ids[title]), only).await;
        assert!(st < 300, "{r}");
    }
    let (st, r) = app.post(&owner, &format!("/pages/{}/archive", ids["Old"]), json!({})).await;
    assert!(st < 300, "{r}");
    let path = "/spaces/PRJ/properties/options";
    let values = |title: &str| {
        let url = format!("/pages/{}/properties", ids[title]);
        let (app, owner) = (&app, &owner);
        async move {
            let (_, r) = app.get(owner, &url).await;
            (r["properties"][0].clone(), r["properties"][1].clone(), r["properties"][2]["value"].clone())
        }
    };

    // what is in use, in any case; pages the caller can't see aren't counted
    let (st, r) = app.get(&editor, &format!("{path}?property=status")).await;
    assert_eq!(st, 200, "{r}");
    assert_eq!(r, json!([{"value": "Done", "color": null, "pages": 1, "editable": 1}, {"value": "In progress", "color": null, "pages": 4, "editable": 2}]));
    let (_, r) = app.get(&owner, &format!("{path}?property=Status")).await;
    assert_eq!((&r[1]["pages"], &r[1]["editable"]), (&json!(5), &json!(4)), "an archived page isn't edited");
    assert_eq!(app.get(&owner, &format!("{path}?property=Note")).await.1, json!([]), "no text properties");

    // colours: editors of the space only
    let paint = |value: &str, color: Value| json!({"property": "Status", "value": value, "color": color});
    assert_eq!(app.put(&viewer, path, paint("Done", json!("green"))).await.0, 403);
    assert_eq!(app.put(&editor, path, paint("Done", json!("#ff0000"))).await.0, 400);
    assert_eq!(app.put(&editor, path, paint(" ", json!("green"))).await.0, 400);
    assert_eq!(app.put(&editor, path, paint("Done", json!("purple"))).await.0, 200);
    assert_eq!(app.put(&editor, path, paint("In Progress", json!("pink"))).await.0, 200);
    assert_eq!(app.put(&editor, path, json!({"property": "gas", "value": "h2", "color": "red"})).await.0, 200);
    let (status, gas, _) = values("Borealis").await;
    assert_eq!((&status["colors"], &gas["colors"]), (&json!({"in progress": "pink"}), &json!({"H2": "red"})));
    let (_, r) = app.get(&owner, "/reports/properties?spaces=PRJ,OPS").await;
    let color = |title: &str| r["rows"].as_array().unwrap().iter().find(|x| x["page"]["title"] == title).unwrap()["values"]["Status"]["colors"].clone();
    assert_eq!((color("Apollo"), color("Other")), (json!({"In progress": "pink"}), Value::Null), "other spaces have their own");
    let (_, keys) = app.get(&owner, "/spaces/PRJ/properties").await;
    let status = keys.as_array().unwrap().iter().find(|k| k["key"] == "Status").unwrap();
    assert_eq!(status["colors"]["Done"], "purple");
    assert_eq!(app.put(&editor, path, paint("Done", json!(null))).await.0, 200);
    assert!(values("Cassini").await.0.get("colors").is_none());

    // renaming: refused for readers and bad names
    let rename = |property: &str, value: &str, to: Value| json!({"property": property, "value": value, "to": to});
    assert_eq!(app.post(&viewer, path, rename("Status", "Done", json!("Ready"))).await.0, 403);
    for bad in [json!(" "), json!("x".repeat(201))] {
        assert_eq!(app.post(&editor, path, rename("Status", "Done", bad)).await.0, 400);
    }
    assert_eq!(app.post(&editor, path, rename("Gas", "CO", json!("CO, CO2"))).await.0, 400, "a comma would make two");
    let mut painted = rename("Status", "Done", json!("Ready"));
    painted["color"] = json!("crimson");
    assert_eq!(app.post(&editor, path, painted).await.0, 400);
    assert_eq!(values("Cassini").await.0["value"], "Done", "nothing was changed");

    // on the pages the caller may edit, in this space, in this property; the colour goes along
    let (st, r) = app.post(&editor, path, rename("status", "in progress", json!("Doing,  now"))).await;
    assert_eq!((st, r), (200, json!({"changed": 2, "kept": 2})));
    for title in ["Apollo", "Borealis"] {
        let (status, _, note) = values(title).await;
        assert_eq!((&status["value"], &status["colors"], &note), (&json!("Doing, now"), &json!({"Doing, now": "pink"}), &json!("In progress")), "{title}");
    }
    for title in ["Locked", "Secret", "Old", "Other"] {
        assert_eq!(values(title).await.0["value"], "In progress", "{title}");
    }
    let mut painted = rename("Status", "Done", json!("Ready"));
    painted["color"] = json!("green");
    app.post(&editor, path, painted).await;
    assert_eq!(values("Cassini").await.0["colors"], json!({"Ready": "green"}));

    // and back: not the colour it had before
    app.put(&editor, path, paint("Ready", json!("orange"))).await;
    app.post(&editor, path, rename("Status", "Ready", json!("Done"))).await;
    app.put(&editor, path, paint("Done", json!("blue"))).await;
    app.post(&editor, path, rename("Status", "Done", json!("Ready"))).await;
    assert_eq!(values("Cassini").await.0["colors"], json!({"Ready": "blue"}));
    app.put(&editor, path, paint("Ready", json!("green"))).await;
    app.put(&editor, path, paint("Done", json!(null))).await;

    // an empty column of a board can ask for the colour of its value
    let (_, r) = app.get(&owner, &format!("{path}?property=Status&also=Done,Doing")).await;
    assert!(r.as_array().unwrap().iter().all(|o| o["pages"] != 0), "no colour was chosen for these: {r}");
    app.put(&editor, path, paint("Later", json!("brown"))).await;
    let (_, r) = app.get(&owner, &format!("{path}?property=Status&also=%20Later,Ready")).await;
    let later: Vec<&Value> = r.as_array().unwrap().iter().filter(|o| o["pages"] == 0).collect();
    assert_eq!(later, [&json!({"value": "Later", "color": "brown", "pages": 0, "editable": 0})]);

    // the name of the property is checked here too
    for bad in ["", &"x".repeat(101)] {
        assert_eq!(app.post(&editor, path, rename(bad, "CO", json!("H2"))).await.0, 400);
    }

    // to a value in use: both become one, no label twice, and it keeps its own colour or none
    app.put(&editor, path, json!({"property": "Gas", "value": "O2", "color": "brown"})).await;
    app.put(&editor, path, json!({"property": "Gas", "value": "H2", "color": null})).await;
    let (_, r) = app.post(&owner, path, rename("Gas", "O2", json!("O2"))).await;
    assert_eq!(r["changed"], 2);
    app.put(&editor, path, json!({"property": "Gas", "value": "CO", "color": "yellow"})).await;
    let (_, r) = app.post(&editor, path, rename("Gas", "co", json!("H2"))).await;
    assert_eq!(r, json!({"changed": 2, "kept": 2}));
    assert_eq!(values("Apollo").await.1["value"], json!(["H2"]));
    let (_, gas, _) = values("Borealis").await;
    assert_eq!((&gas["value"], &gas["colors"]), (&json!(["H2", "O2"]), &json!({"O2": "brown"})), "H2 doesn't get the yellow of CO");

    // removing
    assert_eq!(app.post(&viewer, path, rename("Gas", "H2", json!(null))).await.0, 403);
    let (_, r) = app.post(&editor, path, rename("Gas", "H2", json!(null))).await;
    assert_eq!(r, json!({"changed": 2, "kept": 0}));
    assert_eq!((values("Apollo").await.1["value"].clone(), values("Borealis").await.1["value"].clone()), (json!(null), json!(["O2"])));
    let (_, r) = app.get(&owner, "/reports/properties?spaces=PRJ&where=Gas%20%3D%20O2").await;
    assert_eq!(r["rows"].as_array().unwrap().len(), 2, "the text for filters follows: {r}");

    // a copy of the space has the colours too
    let (st, r) = app.post(&owner, "/spaces/PRJ/copy", json!({"key": "COPY", "name": "Copy"})).await;
    assert!(st < 300, "{r}");
    let (_, r) = app.get(&owner, "/spaces/COPY/properties/options?property=Status").await;
    assert!(r.as_array().unwrap().contains(&json!({"value": "Ready", "color": "green", "pages": 1, "editable": 1})), "{r}");
    let (_, r) = app.get(&owner, "/spaces/COPY/properties/options?property=Status&also=Later").await;
    assert!(!r.to_string().contains("Later"), "only of values its pages have: {r}");
}

/// A property gets another name on the pages of a report that the caller may edit.
#[tokio::test(flavor = "multi_thread")]
async fn rename_property() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    let (_, me) = app.get(&owner, "/me").await;
    let owner_id = me["user"]["id"].as_str().unwrap().to_string();
    let (editor, editor_id) = app.user(&owner, "eda@acme.test", "member").await;
    let (viewer, viewer_id) = app.user(&owner, "vic@acme.test", "member").await;
    app.post(&owner, "/spaces", json!({"key": "PRJ", "name": "PRJ", "defaultRole": "none"})).await;
    let grants = json!([{"subjectType": "user", "subjectId": owner_id, "role": "admin"}, {"subjectType": "user", "subjectId": editor_id, "role": "editor"},
        {"subjectType": "user", "subjectId": viewer_id, "role": "viewer"}]);
    let (st, r) = app.put(&owner, "/spaces/PRJ/permissions", json!({"defaultRole": "none", "grants": grants})).await;
    assert!(st < 300, "{r}");
    let mut ids = std::collections::HashMap::new();
    for title in ["Apollo", "Borealis", "Locked", "Secret", "Elsewhere", "Old", "Plain"] {
        let (_, page) = app.post(&owner, "/pages", json!({"spaceKey": "PRJ", "title": title})).await;
        let id = page["id"].as_str().unwrap().to_string();
        let mut props = vec![json!({"key": "Size", "type": "number", "value": 3})];
        if title != "Plain" {
            props.insert(0, json!({"key": "Status", "type": "select", "value": "Open"}));
        }
        let (st, r) = app.put(&owner, &format!("/pages/{id}/properties"), json!({"properties": props})).await;
        assert_eq!(st, 200, "{r}");
        ids.insert(title, id);
    }
    for (title, kind) in [("Locked", "edit"), ("Secret", "view")] {
        let only = json!({"restrictions": [{"kind": kind, "subjectType": "user", "subjectId": owner_id}]});
        assert!(app.put(&owner, &format!("/pages/{}/restrictions", ids[title]), only).await.0 < 300);
    }
    assert!(app.post(&owner, &format!("/pages/{}/archive", ids["Old"]), json!({})).await.0 < 300);
    assert_eq!(app.put(&owner, "/spaces/PRJ/properties/options", json!({"property": "Status", "value": "Open", "color": "pink"})).await.0, 200);
    let keys = |title: &str| {
        let url = format!("/pages/{}/properties", ids[title]);
        let (app, owner) = (&app, &owner);
        async move {
            let (_, r) = app.get(owner, &url).await;
            r["properties"].as_array().unwrap().iter().map(|p| p["key"].as_str().unwrap().to_string()).collect::<Vec<_>>()
        }
    };
    let path = "/reports/properties/rename";
    let pages: Vec<&String> = ids.iter().filter(|(title, _)| **title != "Elsewhere").map(|(_, id)| id).collect();
    let body = |property: &str, to: &str| json!({"pages": pages, "property": property, "to": to});

    assert_eq!(app.post(&editor, path, body("Status", "  ")).await.0, 400);
    assert_eq!(app.post(&editor, path, body("Status", &"x".repeat(101))).await.0, 400);
    assert_eq!(app.post(&editor, path, body("Status", "size")).await.0, 409, "the pages have one of that name");
    assert_eq!(keys("Apollo").await, ["Status", "Size"], "nothing was changed");
    let (st, r) = app.post(&viewer, path, body("Status", "State")).await;
    assert_eq!((st, &r["changed"]), (200, &json!(0)), "readers change nothing");

    // not the locked and the archived page, which are counted, nor the secret one, which isn't
    let (st, r) = app.post(&editor, path, body("status", " Our   state ")).await;
    assert_eq!((st, r), (200, json!({"property": "Our state", "changed": 2, "kept": 2})));
    assert_eq!(keys("Apollo").await, ["Our state", "Size"], "it stays in its place");
    for title in ["Locked", "Secret", "Elsewhere", "Old"] {
        assert_eq!(keys(title).await, ["Status", "Size"], "{title}");
    }
    assert_eq!(keys("Plain").await, ["Size"]);
    let (_, r) = app.get(&owner, &format!("/pages/{}/properties", ids["Borealis"])).await;
    assert_eq!((&r["properties"][0]["value"], &r["properties"][0]["colors"]), (&json!("Open"), &json!({"Open": "pink"})), "with its colours");
    // only its case
    let (_, r) = app.post(&editor, path, body("Our state", "Our State")).await;
    assert_eq!(r["changed"], 2);
    // back and forth: the colours are the last ones, not those from an earlier use of the name
    let color = || async {
        let (_, r) = app.get(&owner, &format!("/pages/{}/properties", ids["Borealis"])).await;
        r["properties"][0]["colors"]["Open"].clone()
    };
    assert_eq!(color().await, "pink");
    for (from, to, painted) in [("Our State", "İlerleme", "green"), ("İlerleme", "Our State", "blue"), ("Our State", "İlerleme", "red")] {
        let before = color().await;
        assert_eq!(app.post(&editor, path, body(from, to)).await.1["changed"], 2, "{to}");
        assert_eq!(color().await, before, "{to}");
        assert_eq!(app.put(&editor, "/spaces/PRJ/properties/options", json!({"property": to, "value": "Open", "color": painted})).await.0, 200);
    }
    // a name that other pages of the space have keeps its colours
    assert_eq!(app.post(&editor, path, body("İlerleme", "Status")).await.1["changed"], 2);
    assert_eq!(color().await, "pink");
}
