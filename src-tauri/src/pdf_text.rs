// Changes text that's already in a PDF. src/pdf-text.ts works out what each piece of text on the page should become;
// this rewrites those pieces in the page's drawing instructions and leaves everything else in the file as it was.
use lopdf::{dictionary, xref::XrefType, Dictionary, Document, Object, ObjectId, Stream};
use serde::Deserialize;
use std::ops::Range;
use tauri::ipc;

#[derive(Deserialize)]
struct Edit {
    page: u32,    // from 1
    shows: usize, // how many pieces of text the viewer found on the page
    runs: Vec<Run>,
}

#[derive(Deserialize)]
struct Run {
    at: usize,     // which piece of text on the page, from 0
    old: Vec<u32>, // the letters the viewer saw there, as the font's codes
    new: Vec<Piece>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Piece {
    Move(f64), // as in a TJ: thousandths of the font size, backwards
    Letters(Vec<u32>),
    Other { font: String, letters: Vec<u8> }, // letters the PDF's own font lacks, in one every PDF reader has
}

#[tauri::command]
pub async fn edit_pdf_text(request: ipc::Request<'_>) -> Result<ipc::Response, String> {
    let ipc::InvokeBody::Raw(pdf) = request.body() else { return Err("no PDF to edit".into()) };
    let edit = request.headers().get("edit").ok_or("no edit")?;
    let edit = serde_json::from_slice(edit.as_bytes()).map_err(|e| e.to_string())?;
    apply(pdf, &edit).map(ipc::Response::new)
}

fn apply(pdf: &[u8], edit: &Edit) -> Result<Vec<u8>, String> {
    let failed = |e: lopdf::Error| e.to_string();
    let mut doc = Document::load_mem(pdf).map_err(failed)?;
    if doc.is_encrypted() || doc.was_encrypted() {
        return Err("it's protected with a password or permissions".into());
    }
    let page = *doc.get_pages().get(&edit.page).ok_or("no such page")?;
    let mut content = doc.get_page_content(page);
    let shows = shows(&content);
    // The viewer and this read the page separately. If they disagree about it, the wrong words could change.
    let mismatch = "the page isn't written in a way I can change safely";
    if shows.len() != edit.shows {
        return Err(mismatch.into());
    }
    let mut runs: Vec<&Run> = edit.runs.iter().collect();
    runs.sort_by_key(|r| std::cmp::Reverse(r.at)); // from the end, so earlier positions stay right
    for run in runs {
        let show = shows.get(run.at).ok_or(mismatch)?;
        let width = if show.text.len() == run.old.len() { 1 } else { 2 }; // bytes per letter
        if show.text != codes(&run.old, width) {
            return Err(mismatch.into());
        }
        content.splice(show.span.clone(), show.write(&run.new, width));
    }

    let mut stream = Stream::new(Dictionary::new(), content);
    stream.compress().map_err(failed)?;
    let stream = doc.add_object(stream);
    let others = edit.runs.iter().flat_map(|r| &r.new).filter_map(|p| if let Piece::Other { font, .. } = p { Some(font) } else { None });
    let resources = with_fonts(&doc, page, others);
    let page = doc.get_dictionary_mut(page).map_err(failed)?;
    page.set("Contents", stream);
    page.set("Resources", resources);

    doc.prune_objects(); // the old text goes with the old instructions
    let mut out = Vec::new();
    if matches!(doc.reference_table.cross_reference_type, XrefType::CrossReferenceStream) {
        doc.save_modern(&mut out) // packed, as it came
    } else {
        doc.save_to(&mut out)
    }
    .map_err(|e| e.to_string())?;
    Ok(out)
}

fn codes(letters: &[u32], width: usize) -> Vec<u8> {
    letters.iter().flat_map(|c| c.to_be_bytes()[4 - width..].to_vec()).collect()
}

// The page's own copy of its resources (they can be shared, or inherited from the pages above it) with these fonts.
fn with_fonts<'a>(doc: &Document, page: ObjectId, fonts: impl Iterator<Item = &'a String>) -> Dictionary {
    let dict = |o: &Object| doc.dereference(o).ok().and_then(|(_, o)| o.as_dict().ok()).cloned();
    let mut resources = Dictionary::new();
    let mut node = doc.get_dictionary(page).ok();
    for _ in 0..64 {
        let Some(n) = node else { break };
        if let Some(r) = n.get(b"Resources").ok().and_then(dict) {
            resources = r;
            break;
        }
        node = n.get(b"Parent").and_then(Object::as_reference).and_then(|p| doc.get_dictionary(p)).ok();
    }
    let mut all = resources.get(b"Font").ok().and_then(dict).unwrap_or_default();
    for font in fonts {
        let name = font.as_str();
        all.set(format!("Pet{name}"), dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => name, "Encoding" => "WinAnsiEncoding" });
    }
    resources.set("Font", all);
    resources
}

// One instruction that writes text (Tj, TJ, ' or ").
struct Show {
    span: Range<usize>, // with its operands
    first: String,      // what ' and " do before writing
    text: Vec<u8>,
    font: String, // "/F1 10.9", as last set
}

impl Show {
    fn write(&self, pieces: &[Piece], width: usize) -> Vec<u8> {
        let hex = |bytes: &[u8]| bytes.iter().map(|b| format!("{b:02X}")).collect::<String>();
        let size = self.font.split_whitespace().last().unwrap_or("1");
        let mut out = format!(" {}[", self.first);
        for piece in pieces {
            match piece {
                Piece::Move(n) => out += &format!("{n} "),
                Piece::Letters(l) => out += &format!("<{}>", hex(&codes(l, width))),
                Piece::Other { font, letters } => {
                    out += &format!("]TJ /Pet{font} {size} Tf [<{}>]TJ {} Tf [", hex(letters), self.font)
                }
            }
        }
        (out + "]TJ ").into_bytes()
    }
}

fn shows(content: &[u8]) -> Vec<Show> {
    let space = |b: u8| matches!(b, 0 | 9 | 10 | 12 | 13 | 32);
    let regular = |b: u8| !space(b) && !b"()<>[]{}/%".contains(&b);
    let until = |from: usize, stop: &dyn Fn(u8) -> bool| content[from..].iter().position(|b| stop(*b)).map_or(content.len(), |n| from + n);
    let words = |r: Range<usize>| String::from_utf8_lossy(&content[r]).split_whitespace().collect::<Vec<_>>().join(" ");
    let (mut shows, mut font, mut saved) = (Vec::new(), String::new(), Vec::new());
    let (mut i, mut operands, mut text) = (0, None, Vec::new());
    while i < content.len() {
        let from = i;
        match content[i] {
            b if space(b) => { i += 1; continue }
            b'%' => { i = until(i, &|b| b == 10 || b == 13); continue }
            b'(' => i = literal(content, i + 1, &mut text),
            b'<' if content.get(i + 1) == Some(&b'<') => i += 2,
            b'<' => {
                let end = until(i, &|b| b == b'>');
                let mut digits: Vec<u8> = content[i + 1..end].iter().filter_map(|b| (*b as char).to_digit(16)).map(|d| d as u8).collect();
                if digits.len() % 2 == 1 {
                    digits.push(0);
                }
                text.extend(digits.chunks(2).map(|d| d[0] << 4 | d[1]));
                i = end + 1;
            }
            b'/' => i = until(i + 1, &|b| !regular(b)),
            b if !regular(b) => i += 1,
            _ => {
                i = until(i, &|b| !regular(b));
                let word = &content[from..i];
                let operand = matches!(word[0], b'0'..=b'9' | b'+' | b'-' | b'.') || [&b"true"[..], b"false", b"null"].contains(&word);
                if !operand {
                    let start = operands.unwrap_or(from);
                    match word {
                        b"Tf" => font = words(start..from),
                        b"q" => saved.push(font.clone()),
                        b"Q" => font = saved.pop().unwrap_or(font),
                        b"Tj" | b"TJ" | b"'" | b"\"" => {
                            let first = match word {
                                b"'" => "T* ".into(),
                                b"\"" => {
                                    let set = words(start..from);
                                    let mut set = set.split(' ');
                                    format!("{} Tw {} Tc T* ", set.next().unwrap_or("0"), set.next().unwrap_or("0"))
                                }
                                _ => String::new(),
                            };
                            shows.push(Show { span: start..i, first, text: std::mem::take(&mut text), font: font.clone() });
                        }
                        // A picture written into the page: raw bytes up to an EI that ordinary instructions follow.
                        b"ID" => {
                            let ends = |p: usize| {
                                space(content[p - 1]) && content[p..].starts_with(b"EI")
                                    && content[p + 2..].first().is_none_or(|b| space(*b))
                                    && content[p + 2..].iter().take(12).all(|b| space(*b) || (32..127).contains(b))
                            };
                            i = (i + 1..content.len()).find(|p| ends(*p)).map_or(content.len(), |p| p + 2);
                        }
                        _ => {}
                    }
                    operands = None;
                    text.clear();
                    continue;
                }
            }
        }
        operands.get_or_insert(from);
    }
    shows
}

// Reads a (string) from just after its bracket, and says where it ends.
fn literal(content: &[u8], mut i: usize, text: &mut Vec<u8>) -> usize {
    let mut depth = 1;
    while let Some(&b) = content.get(i) {
        i += 1;
        match b {
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            b'\\' => {
                let Some(&e) = content.get(i) else { break };
                i += 1;
                match e {
                    b'n' => text.push(10),
                    b'r' => text.push(13),
                    b't' => text.push(9),
                    b'b' => text.push(8),
                    b'f' => text.push(12),
                    b'0'..=b'7' => {
                        let more = content[i..].iter().take(2).take_while(|b| (b'0'..=b'7').contains(*b)).count();
                        text.push(content[i - 1..i + more].iter().fold(0u32, |n, d| n * 8 + (d - b'0') as u32) as u8);
                        i += more;
                    }
                    13 => i += (content.get(i) == Some(&10)) as usize, // a line break in the file, not in the text
                    10 => {}
                    _ => text.push(e),
                }
                continue;
            }
            13 => {
                i += (content.get(i) == Some(&10)) as usize;
                text.push(10);
                continue;
            }
            _ => {}
        }
        text.push(b);
    }
    i
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_way_of_writing_text_is_found_and_nothing_else() {
        let page = br#"q /F1 12 Tf (not (shown\)) \101\n) /Span <</ActualText (no)>> BDC [(A)-28(B\050)<4>]TJ % (no) Tj
            /F2 9 Tf(x)' 1 2 (y)" Q BI /W 2 ID (zz) Tj EI)x
 EI <0041 0042>Tj"#;
        let found = shows(page);
        let text: Vec<_> = found.iter().map(|s| (s.text.as_slice(), s.font.as_str(), s.first.as_str())).collect();
        assert_eq!(text, [
            (&b"AB(\x40"[..], "/F1 12", ""),
            (b"x", "/F2 9", "T* "),
            (b"y", "/F2 9", "1 Tw 2 Tc T* "),
            (b"\0A\0B", "", ""),
        ]);
        assert!(page[found[0].span.clone()].starts_with(b"[(A)") && page[found[0].span.clone()].ends_with(b"]TJ"));
    }

    // Two pages that share their resources and their text.
    fn two_pages() -> Vec<u8> {
        let mut doc = Document::with_version("1.4");
        let pages = doc.new_object_id();
        let font = doc.add_object(dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "ABCDEF+Some" });
        let content = doc.add_object(Stream::new(Dictionary::new(), b"BT /F1 10 Tf 5 5 Td [(old)-300(word)]TJ 0 -12 Td (next) Tj ET".to_vec()));
        let kids: Vec<Object> = (0..2).map(|_| doc.add_object(dictionary! { "Type" => "Page", "Parent" => pages, "Contents" => content }).into()).collect();
        doc.objects.insert(pages, dictionary! { "Type" => "Pages", "Count" => 2, "Kids" => kids, "Resources" => dictionary! { "Font" => dictionary! { "F1" => font } } }.into());
        let root = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages });
        doc.trailer.set("Root", root);
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    #[test]
    fn a_line_changes_on_its_page_only() {
        let pdf = two_pages();
        let edit = |old: &str| serde_json::from_str::<Edit>(&format!(
            r#"{{"page":2,"shows":2,"runs":[{{"at":0,"old":{old},"new":[[110,101],-300,{{"font":"Times-Roman","letters":[122]}},[119]]}}]}}"#,
        )).unwrap();
        let after = apply(&pdf, &edit("[111,108,100,119,111,114,100]")).unwrap();
        let doc = Document::load_mem(&after).unwrap();
        let pages = doc.get_pages();
        let text = |n| String::from_utf8(doc.get_page_content(pages[&n])).unwrap();
        assert!(text(1).contains("[(old)-300(word)]TJ"));
        assert!(text(2).contains("5 5 Td  [<6E65>-300 ]TJ /PetTimes-Roman 10 Tf [<7A>]TJ /F1 10 Tf [<77>]TJ  0 -12 Td (next) Tj"), "{}", text(2));
        let fonts = doc.get_page_fonts(pages[&2]).unwrap();
        assert!(fonts.contains_key(&b"F1"[..]) && fonts.contains_key(&b"PetTimes-Roman"[..]));
        // Not the letters it was told to expect: nothing changes.
        assert!(apply(&pdf, &edit("[111,108,100,119,111,114,115]")).is_err());
    }
}
