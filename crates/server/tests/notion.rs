//! Notion "Markdown & CSV" exports through the Markdown importer.

mod common;

use std::io::Write;

use serde_json::{Value, json};

fn zip(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for (name, data) in files {
        w.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
        w.write_all(data).unwrap();
    }
    w.finish().unwrap().into_inner()
}

#[tokio::test(flavor = "multi_thread")]
async fn notion_export_becomes_a_clean_page_tree() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "NOTION", "name": "From Notion"})).await;
    let (a, b, c, d) = ("1".repeat(32), "2".repeat(32), "3".repeat(32), "4".repeat(32));
    let png = b"\x89PNG\r\n\x1a\nnotion".to_vec();
    let root_md = format!(
        "# Team Wiki\n\nWelcome. Start with [Onboarding](Team%20Wiki%20{a}/Onboarding%20{b}.md) and see [Projects](Team%20Wiki%20{a}/Projects%20{c}.csv).\n"
    );
    let onboarding_md = format!("# Onboarding\n\n![Laptop](Onboarding%20{b}/laptop.png)\n\nBack to [Team Wiki](../Team%20Wiki%20{a}.md).\n");
    let apollo_md = "# Apollo\n\nStatus: Active\nOwner: Ann\nDue: December 1, 2026\n\nDetails.\n".to_string();
    let names = [
        format!("Team Wiki {a}.md"),
        format!("Team Wiki {a}/Onboarding {b}.md"),
        format!("Team Wiki {a}/Onboarding {b}/laptop.png"),
        format!("Team Wiki {a}/Projects {c}.csv"),
        format!("Team Wiki {a}/Projects {c}_all.csv"),
        format!("Team Wiki {a}/Projects {c}/Apollo {d}.md"),
    ];
    let inner = zip(&[
        (&names[0], root_md.as_bytes()),
        (&names[1], onboarding_md.as_bytes()),
        (&names[2], &png),
        (&names[3], b"Name,Status\nApollo,Active\n"),
        (
            &names[4],
            b"\xef\xbb\xbfName,Status,Owner,Due\r\nApollo,Active,Ann,\"December 1, 2026\"\r\nBorealis,Paused,\"Ben, Bo\",\r\nCassini,Active,Cyd,2027/01/05\r\n",
        ),
        (&names[5], apollo_md.as_bytes()),
    ]);
    // Notion's download wraps the export in another zip
    let outer = zip(&[("Export-0f3c2a.zip", &inner)]);
    let form = reqwest::multipart::Form::new().text("spaceKey", "NOTION").part("file", reqwest::multipart::Part::bytes(outer).file_name("notion-export.zip"));
    let r = owner.post(app.url("/imports/markdown")).multipart(form).send().await.unwrap();
    assert_eq!(r.status(), 201, "{}", r.text().await.unwrap());
    let res: Value = r.json().await.unwrap();
    assert_eq!(res["attachments"], 1);

    let (_, tree) = app.get(&owner, "/spaces/NOTION/tree").await;
    let nodes = tree["nodes"].as_array().unwrap();
    let titles: Vec<&str> = nodes.iter().map(|n| n["title"].as_str().unwrap()).collect();
    for t in ["Team Wiki", "Onboarding", "Projects", "Apollo"] {
        assert_eq!(titles.iter().filter(|x| **x == t).count(), 1, "exactly one {t}: {titles:?}");
    }
    assert!(!titles.iter().any(|t| t.contains("1111") || t.ends_with(".csv")), "no Notion ids in titles: {titles:?}");
    let id = |t: &str| nodes.iter().find(|n| n["title"] == t).unwrap()["id"].as_str().unwrap().to_string();
    let parent = |t: &str| nodes.iter().find(|n| n["title"] == t).unwrap()["parentId"].as_str().map(String::from);
    assert_eq!(parent("Onboarding"), Some(id("Team Wiki")));
    assert_eq!(parent("Projects"), Some(id("Team Wiki")));
    assert_eq!(parent("Apollo"), Some(id("Projects")));

    // links between pages and to the database resolve; the image is an attachment
    let (_, root) = app.get(&owner, &format!("/pages/{}", id("Team Wiki"))).await;
    let s = root["content"].to_string();
    assert!(s.contains(&format!("/pages/{}", id("Onboarding"))) && s.contains(&format!("/pages/{}", id("Projects"))), "{s}");
    let (_, onb) = app.get(&owner, &format!("/pages/{}", id("Onboarding"))).await;
    let s = onb["content"].to_string();
    assert!(s.contains("/api/attachments/") && s.contains(&format!("/pages/{}", id("Team Wiki"))), "{s}");

    // the database is a table (all properties), rows link to their pages
    let (_, db) = app.get(&owner, &format!("/pages/{}", id("Projects"))).await;
    let s = db["content"].to_string();
    assert!(s.contains("\"type\":\"table\"") && s.contains("Owner") && s.contains("Ben, Bo"), "{s}");
    assert!(s.contains(&format!("/pages/{}", id("Apollo"))), "row links to its page: {s}");
    assert!(!s.contains("wikilink:Borealis") && !s.contains("missing?space=NOTION&title=Borealis"), "rows without pages aren't links");

    // a row page gets the row's columns as typed properties instead of "Key: Value" lines
    let (_, apollo) = app.get(&owner, &format!("/pages/{}", id("Apollo"))).await;
    let props: Vec<(String, String, Value)> = apollo["properties"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| (p["key"].as_str().unwrap().into(), p["type"].as_str().unwrap().into(), p["value"].clone()))
        .collect();
    assert_eq!(
        props,
        vec![
            ("Status".into(), "select".into(), json!("Active")),
            ("Owner".into(), "text".into(), json!("Ann")),
            ("Due".into(), "date".into(), json!("2026-12-01")),
        ]
    );
    let s = apollo["content"].to_string();
    assert!(!s.contains("Status: Active") && s.contains("Details."), "property lines removed: {s}");
}

/// A CSV table too wide for a page gets column widths and a page of full width.
#[tokio::test(flavor = "multi_thread")]
async fn wide_csv_tables_get_a_wide_page() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "WIDE", "name": "Tables"})).await;
    let wide = format!("{}\n{}\n", ["Responsibility"; 13].join(","), ["Administration"; 13].join(","));
    let export = zip(&[("Wide.csv", wide.as_bytes()), ("Narrow.csv", b"Name,Status\nApollo,Active\n")]);
    let form = reqwest::multipart::Form::new().text("spaceKey", "WIDE").part("file", reqwest::multipart::Part::bytes(export).file_name("export.zip"));
    let r = owner.post(app.url("/imports/markdown")).multipart(form).send().await.unwrap();
    assert_eq!(r.status(), 201, "{}", r.text().await.unwrap());
    let (_, tree) = app.get(&owner, "/spaces/WIDE/tree").await;
    for (title, full) in [("Wide", true), ("Narrow", false)] {
        let node = tree["nodes"].as_array().unwrap().iter().find(|n| n["title"] == title).unwrap();
        let (_, page) = app.get(&owner, &format!("/pages/{}", node["id"].as_str().unwrap())).await;
        assert_eq!(page["fullWidth"], full, "{title}");
        assert_eq!(page["content"].to_string().contains("\"colwidth\":[150]"), full, "{title}: {}", page["content"]);
    }
}

/// Newer exports: ids in the file names, but not in the folder names.
#[tokio::test(flavor = "multi_thread")]
async fn notion_folders_without_ids_belong_to_their_page() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "NOIDS", "name": "Notion folders"})).await;
    let id = |c: &str| c.repeat(32);
    let export = zip(&[
        (&format!("Team {}.md", id("1")), format!("# Team\n\n[Projects](Team/Projects%20{}.csv)\n", id("2")).as_bytes()),
        (&format!("Team/Projects {}.csv", id("2")), b"Name,Status\nApollo,Active\n"),
        (&format!("Team/Projects {}_all.csv", id("2")), b"Name,Status,Owner\nApollo,Active,Ann\nBorealis,Paused,Ben\n"),
        (&format!("Team/Projects/Apollo {}.md", id("3")), b"# Apollo\n\nStatus: Active\nOwner: Ann\n\nDetails.\n"),
        (&format!("Team/Projects/Borealis {}.md", id("4")), b"# Borealis\n\nStatus: Paused\nOwner: Ben\n"),
        // a page with the same name as the database: the folder is not its own
        (&format!("Team/Projects {}.md", id("5")), b"# Projects\n\nAbout our projects.\n"),
        // a page elsewhere with the title of a row
        (&format!("Apollo {}.md", id("6")), b"# Apollo\n\nNot the row.\n"),
    ]);
    let form = reqwest::multipart::Form::new().text("spaceKey", "NOIDS").part("file", reqwest::multipart::Part::bytes(export).file_name("export.zip"));
    let r = owner.post(app.url("/imports/markdown")).multipart(form).send().await.unwrap();
    assert_eq!(r.status(), 201, "{}", r.text().await.unwrap());

    let (_, tree) = app.get(&owner, "/spaces/NOIDS/tree").await;
    let nodes = tree["nodes"].as_array().unwrap();
    let find = |title: &str, parent: Option<&str>| {
        let hits: Vec<&str> = nodes.iter().filter(|n| n["title"] == title && n["parentId"].as_str() == parent).map(|n| n["id"].as_str().unwrap()).collect();
        assert_eq!(hits.len(), 1, "{title} below {parent:?}: {nodes:?}");
        hits[0].to_string()
    };
    let row_parent = nodes.iter().find(|n| n["title"] == "Borealis").unwrap()["parentId"].as_str().unwrap();
    let (_, db) = app.get(&owner, &format!("/pages/{row_parent}")).await;
    assert_eq!(db["title"], "Projects");
    let apollo = find("Apollo", Some(row_parent));
    let table = db["content"].to_string();
    assert!(table.contains("\"table\"") && table.contains(&format!("/pages/{apollo}")), "the rows are below the table and linked: {table}");
    // the team page, the database, the page of the same name, two rows and the other Apollo
    let team = db["parentId"].as_str().unwrap();
    assert_eq!(nodes.iter().filter(|n| n["title"] == "Team").count(), 1, "{nodes:?}");
    assert_eq!(nodes.iter().filter(|n| n["title"] == "Projects" && n["parentId"] == team).count(), 2, "{nodes:?}");

    let (_, page) = app.get(&owner, &format!("/pages/{apollo}")).await;
    let props = page["properties"].to_string();
    assert!(props.contains("Active") && props.contains("Ann"), "{props}");
    let text = page["content"].to_string();
    assert!(text.contains("Details.") && !text.contains("Status:"), "{text}");
}

/// Rows of a database with the same title: each links to its own page and gives it its properties.
#[tokio::test(flavor = "multi_thread")]
async fn rows_with_the_same_title_lead_to_their_own_pages() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "ROWS", "name": "Rows"})).await;
    let id = |c: &str| c.repeat(32);
    let export = zip(&[
        (&format!("Orders {}.csv", id("a")), b"Name,Status,City\nOrder,Done,Oslo\nOrder,Open,Rome\n"),
        (&format!("Orders/Order {}.md", id("1")), b"# Order\n\nStatus: Open\nCity: Rome\n\nFrom Rome.\n"),
        (&format!("Orders/Order {}.md", id("2")), b"# Order\n\nStatus: Done\nCity: Oslo\n\nFrom Oslo.\n"),
    ]);
    let form = reqwest::multipart::Form::new().text("spaceKey", "ROWS").part("file", reqwest::multipart::Part::bytes(export).file_name("export.zip"));
    let r = owner.post(app.url("/imports/markdown")).multipart(form).send().await.unwrap();
    assert_eq!(r.status(), 201, "{}", r.text().await.unwrap());
    let (_, tree) = app.get(&owner, "/spaces/ROWS/tree").await;
    let db = tree["nodes"].as_array().unwrap().iter().find(|n| n["title"] == "Orders").unwrap()["id"].as_str().unwrap();
    let (_, db) = app.get(&owner, &format!("/pages/{db}")).await;
    let rows = db["content"]["content"][0]["content"].as_array().unwrap();
    for (row, city) in rows[1..].iter().zip(["Oslo", "Rome"]) {
        let href = row["content"][0]["content"][0]["content"][0]["marks"][0]["attrs"]["href"].as_str().unwrap();
        let (_, page) = app.get(&owner, href).await;
        let text = page["content"].to_string();
        assert!(text.contains(&format!("From {city}.")) && !text.contains("Status:"), "{city}: {text}");
        let (_, props) = app.get(&owner, &format!("{href}/properties")).await;
        assert!(props.to_string().contains(city), "{city}: {props}");
    }
}

/// Notion writes line breaks inside table cells as they are.
#[tokio::test(flavor = "multi_thread")]
async fn line_breaks_in_table_cells_keep_the_table() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "CELLS", "name": "Table cells"})).await;
    let export = zip(&[(
        &format!("Limits {}.md", "1".repeat(32)),
        b"# Limits\n\n| Test\n(step) | Limit |\n| --- | --- |\n| First\nsecond line | 5 V |\n| Last | **3 V**\n- idle |\n\nAfter.\n",
    )]);
    let form = reqwest::multipart::Form::new().text("spaceKey", "CELLS").part("file", reqwest::multipart::Part::bytes(export).file_name("export.zip"));
    let r = owner.post(app.url("/imports/markdown")).multipart(form).send().await.unwrap();
    assert_eq!(r.status(), 201, "{}", r.text().await.unwrap());
    let (_, tree) = app.get(&owner, "/spaces/CELLS/tree").await;
    let id = tree["nodes"].as_array().unwrap().iter().find(|n| n["title"] == "Limits").unwrap()["id"].as_str().unwrap();
    let (_, page) = app.get(&owner, &format!("/pages/{id}")).await;
    let blocks = page["content"]["content"].as_array().unwrap();
    assert_eq!(blocks.iter().map(|b| b["type"].as_str().unwrap()).collect::<Vec<_>>(), ["table", "paragraph"], "{blocks:?}");
    let rows = blocks[0]["content"].as_array().unwrap();
    assert_eq!(rows.iter().map(|r| r["content"].as_array().unwrap().len()).collect::<Vec<_>>(), [2, 2, 2], "{rows:?}");
    let first = rows[1]["content"][0].to_string();
    assert!(first.contains("First") && first.contains("hardBreak") && first.contains("second line"), "{first}");
}

/// Notion links to a database as `Projects <id>.md`, but the export only has its CSV files.
#[tokio::test(flavor = "multi_thread")]
async fn notion_links_to_a_database_lead_to_its_page() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "DBLINK", "name": "Database links"})).await;
    let id = |c: &str| c.repeat(32);
    let export = zip(&[
        (
            &format!("Team {}.md", id("1")),
            format!("# Team\n\n[Projects](Team/Projects%20{}.md)\n\n[Notes](Team/Notes%20{}.md)\n\n[Gone](Team/Gone%20{}.md)\n", id("2"), id("4"), id("6"))
                .as_bytes(),
        ),
        // only "_all.csv", as in newer exports
        (&format!("Team/Projects {}_all.csv", id("2")), b"Name,Status\nApollo,Active\n"),
        (
            &format!("Team/Projects/Apollo {}.md", id("3")),
            format!("# Apollo\n\nStatus: Active\n\nBack to [Projects](../Projects%20{}.md).\n", id("2")).as_bytes(),
        ),
        // a page and a database of the same name: the link leads to the page
        (&format!("Team/Notes {}.md", id("4")), b"# Notes\n\nA page.\n"),
        (&format!("Team/Notes {}.csv", id("5")), b"Name,Status\nOne,Open\n"),
    ]);
    let form = reqwest::multipart::Form::new().text("spaceKey", "DBLINK").part("file", reqwest::multipart::Part::bytes(export).file_name("export.zip"));
    let r = owner.post(app.url("/imports/markdown")).multipart(form).send().await.unwrap();
    assert_eq!(r.status(), 201, "{}", r.text().await.unwrap());

    let (_, tree) = app.get(&owner, "/spaces/DBLINK/tree").await;
    let nodes = tree["nodes"].as_array().unwrap();
    let ids = |title: &str| -> Vec<String> { nodes.iter().filter(|n| n["title"] == title).map(|n| n["id"].as_str().unwrap().to_string()).collect() };
    let content = async |id: &str| app.get(&owner, &format!("/pages/{id}")).await.1["content"].to_string();
    let [projects] = ids("Projects").try_into().unwrap();
    let mut notes = String::new();
    for n in ids("Notes") {
        if content(&n).await.contains("A page.") {
            notes = n;
        }
    }
    let team = content(&ids("Team")[0]).await;
    assert!(team.contains(&format!("/pages/{projects}")), "{team}");
    assert!(team.contains(&format!("/pages/{notes}")) && !notes.is_empty(), "{team}");
    assert_eq!(team.matches("/missing?").count(), 1, "only the page that isn't in the export is missing: {team}");
    let apollo = content(&ids("Apollo")[0]).await;
    assert!(apollo.contains(&format!("/pages/{projects}")), "{apollo}");
}

/// Pages and databases of the same name share a folder without an id.
#[tokio::test(flavor = "multi_thread")]
async fn notion_shared_folders_go_to_the_right_page() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "SHARED", "name": "Shared folders"})).await;
    let id = |c: &str| c.repeat(32);
    let export = zip(&[
        // the rows' file names differ from their titles, and a page of the same name links to one
        (&format!("Projects {}.csv", id("1")), b"Name,Status\nPlan: a/b first,Active\nPlan: c/d second,Paused\n"),
        (&format!("Projects {}.md", id("2")), format!("# Projects\n\nSee [one](Projects/Plan%20a%20b%20{}.md).\n", id("3")).as_bytes()),
        (&format!("Projects/Plan a b {}.md", id("3")), b"# Plan: a/b first\n\nStatus: Active\n"),
        (&format!("Projects/Plan c d {}.md", id("4")), b"# Plan: c/d second\n\nStatus: Paused\n"),
        // a CSV file with exactly the folder's name: the page keeps its text
        ("Tasks.csv", b"Name,Status\nPaint,Open\n"),
        (&format!("Tasks {}.md", id("5")), b"# Tasks\n\nAbout our tasks.\n"),
        (&format!("Tasks/Paint {}.md", id("6")), b"# Paint\n\nStatus: Open\n"),
    ]);
    let form = reqwest::multipart::Form::new().text("spaceKey", "SHARED").part("file", reqwest::multipart::Part::bytes(export).file_name("export.zip"));
    let r = owner.post(app.url("/imports/markdown")).multipart(form).send().await.unwrap();
    assert_eq!(r.status(), 201, "{}", r.text().await.unwrap());

    let (_, tree) = app.get(&owner, "/spaces/SHARED/tree").await;
    let nodes = tree["nodes"].as_array().unwrap();
    for row in ["Plan: a/b first", "Plan: c/d second", "Paint"] {
        let parent = nodes.iter().find(|n| n["title"] == row).unwrap()["parentId"].as_str().unwrap();
        let (_, db) = app.get(&owner, &format!("/pages/{parent}")).await;
        assert!(db["content"].to_string().contains("\"table\""), "{row} is below its database: {db}");
    }
    let tasks: Vec<&str> = nodes.iter().filter(|n| n["title"] == "Tasks").map(|n| n["id"].as_str().unwrap()).collect();
    assert_eq!(tasks.len(), 2, "{nodes:?}");
    let mut texts = String::new();
    for t in tasks {
        texts += &app.get(&owner, &format!("/pages/{t}")).await.1["content"].to_string();
    }
    assert!(texts.contains("About our tasks."), "{texts}");
}

#[tokio::test(flavor = "multi_thread")]
async fn import_size_limits_are_configurable() {
    let app = common::spawn_with(|c| {
        c.import_max_total_mb = 3;
        c.import_max_file_mb = 2;
    })
    .await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "LIMITS", "name": "Limits"})).await;
    let mb = |n: usize| vec![0u8; n << 20];
    let import = async |files: &[(&str, &[u8])]| {
        let form = reqwest::multipart::Form::new().text("spaceKey", "LIMITS").part("file", reqwest::multipart::Part::bytes(zip(files)).file_name("export.zip"));
        let r = owner.post(app.url("/imports/markdown")).multipart(form).send().await.unwrap();
        (r.status().as_u16(), r.text().await.unwrap())
    };
    let page = b"# Page\n\n[file](a.bin)\n".as_slice();
    let (status, body) = import(&[("Page.md", page), ("a.bin", &mb(2))]).await;
    assert_eq!(status, 201, "{body}");
    let (status, body) = import(&[("Page.md", page), ("a.bin", &mb(3))]).await;
    assert_eq!(status, 400);
    assert!(body.contains("larger than 2 MB"), "{body}");
    let (status, body) = import(&[("Page.md", page), ("a.bin", &mb(2)), ("b.bin", &mb(2))]).await;
    assert_eq!(status, 400);
    assert!(body.contains("larger than 3 MB"), "{body}");

    // Notion's outer zip: the zip inside is no "file" of the import, only the total counts
    let mut x = 1u64;
    let mut noise = || {
        std::iter::repeat_with(|| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x as u8
        })
        .take(1_200_000)
        .collect::<Vec<u8>>()
    };
    let (status, body) = import(&[("Export-1.zip", &zip(&[("Page.md", page), ("a.bin", &noise())]))]).await;
    assert_eq!(status, 201, "{body}");
    let inner = zip(&[("Page.md", page), ("a.bin", &noise()), ("b.bin", &noise())]);
    assert!(inner.len() > 2 << 20);
    let (status, body) = import(&[("Export-1.zip", &inner)]).await;
    assert_eq!(status, 400);
    assert!(body.contains("zip content larger than 3 MB"), "the unpacked zip and its files count towards the total: {body}");
    let (status, body) = import(&[("Export-1.zip", &zip(&[("Page.md", page), ("a.bin", &mb(3))]))]).await;
    assert_eq!(status, 400);
    assert!(body.contains("a.bin is larger than 2 MB"), "{body}");
}

#[tokio::test(flavor = "multi_thread")]
async fn word_file_attached_in_notion_stays_an_attachment() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "NDOC", "name": "Notion files"})).await;
    let id = "5".repeat(32);
    let page = format!("# Übersicht\n\n[Größe.docx](%C3%9Cbersicht%20{id}/Gr%C3%B6%C3%9Fe.docx)\n");
    let file = format!("Übersicht {id}/Größe.docx");
    // not a readable Word file: it must be stored as it is, not converted
    let export = zip(&[(&format!("Übersicht {id}.md"), page.as_bytes()), (&file, b"original bytes")]);
    let form = reqwest::multipart::Form::new().text("spaceKey", "NDOC").part("file", reqwest::multipart::Part::bytes(export).file_name("export.zip"));
    let r = owner.post(app.url("/imports/markdown")).multipart(form).send().await.unwrap();
    assert_eq!(r.status(), 201, "{}", r.text().await.unwrap());
    let res: Value = r.json().await.unwrap();
    assert_eq!(res["attachments"], 1);
    let (_, tree) = app.get(&owner, "/spaces/NDOC/tree").await;
    let nodes = tree["nodes"].as_array().unwrap();
    assert!(!nodes.iter().any(|n| n["title"].as_str().unwrap().contains("Größe")), "the Word file isn't a page: {nodes:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn every_attached_file_of_a_notion_export_is_kept() {
    let app = common::spawn().await;
    let owner = app.setup().await;
    app.post(&owner, "/spaces", json!({"key": "NFILES", "name": "Notion files"})).await;
    let (db, row) = ("6".repeat(32), "7".repeat(32));
    let export = zip(&[
        // two different files with the same name
        (&format!("Photos {row}.md"), b"# Photos\n\n[scan.pdf](one/scan.pdf)\n\n[scan.pdf](two/scan.pdf)\n"),
        ("one/scan.pdf", b"first"),
        ("two/scan.pdf", b"second, longer"),
        // a database row with a "Files & media" property: plain paths, not links
        (&format!("Orders {db}.csv"), format!("Name,Status,Files,Quote,Invoice\nLamp,Open,\"Orders {db}/x/Offer%201.pdf, Orders {db}/x/Terms.docx\",Orders {db}/x/Offer%201.pdf,Orders {db}/x/Offer%201.pdf\nDesk,Open,\"Orders {db}/x/Offer%201.pdf, https://example.com/desk, by mail\"\n").as_bytes()),
        (
            &format!("Orders {db}/Lamp {row}.md"),
            format!("# Lamp\n\nStatus: Open\nFiles: ../Orders%20{db}/x/Offer%201.pdf, ../Orders%20{db}/x/Terms.docx\n\nDetails.\n").as_bytes(),
        ),
        (&format!("Orders {db}/Desk {}.md", "8".repeat(32)), b"# Desk\n\nMore.\n"),
        (&format!("Orders {db}/x/Offer 1.pdf"), b"offer"),
        (&format!("Orders {db}/x/Terms.docx"), b"terms"),
    ]);
    let form = reqwest::multipart::Form::new().text("spaceKey", "NFILES").part("file", reqwest::multipart::Part::bytes(export).file_name("export.zip"));
    let r = owner.post(app.url("/imports/markdown")).multipart(form).send().await.unwrap();
    assert_eq!(r.status(), 201, "{}", r.text().await.unwrap());
    let res: Value = r.json().await.unwrap();
    assert_eq!(res["attachments"], 6);

    let (_, tree) = app.get(&owner, "/spaces/NFILES/tree").await;
    let page = |title: &str| {
        let nodes = tree["nodes"].as_array().unwrap();
        nodes.iter().find(|n| n["title"] == title).unwrap_or_else(|| panic!("no page {title}: {nodes:?}"))["id"].as_str().unwrap().to_string()
    };
    let files = async |id: String| {
        let (_, list) = app.get(&owner, &format!("/pages/{id}/attachments")).await;
        let list = list.as_array().or_else(|| list["attachments"].as_array()).unwrap().clone();
        let mut names: Vec<(String, i64)> = list.iter().map(|a| (a["filename"].as_str().unwrap().to_string(), a["size"].as_i64().unwrap())).collect();
        names.sort();
        names
    };
    assert_eq!(files(page("Photos")).await, [("scan (2).pdf".to_string(), 14), ("scan.pdf".to_string(), 5)]);
    // the table links to them as well
    let (_, table) = app.get(&owner, &format!("/pages/{}", page("Orders"))).await;
    assert_eq!(table["fullWidth"], false, "columns are sized by the names of the files, not by their paths");
    let table = table["content"].to_string();
    assert!(table.contains("Offer 1.pdf") && table.contains("/api/attachments/") && !table.contains("/x/Offer"), "{table}");
    assert_eq!(files(page("Lamp")).await, [("Offer 1.pdf".to_string(), 5), ("Terms.docx".to_string(), 5)]);
    // what is no file of the import stays, in the table and in the row's property
    assert!(table.contains("https://example.com/desk, by mail"), "{table}");
    let (_, desk) = app.get(&owner, &format!("/pages/{}", page("Desk"))).await;
    assert!(desk["properties"].to_string().contains("Offer 1.pdf, https://example.com/desk, by mail"), "{}", desk["properties"]);
}
