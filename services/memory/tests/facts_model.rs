//! The fact prompt against the real model, through the LLM Gateway. Nothing is stored.
//!
//! Ignored by default: `AURA_LLM_GATEWAY_URL=http://… cargo test -p aura-memory --test facts_model -- --ignored`

use aura_memory::summarizer::{LlmGatewaySummarizer, Summarizer, TurnTranscript};
use serde_json::{json, Value};

const TENANT: &str = "00000000-0000-0000-0000-000000000000";

fn known() -> Vec<Value> {
    [
        ("엄마", "거주지", "대전"),
        ("사용자", "거주지", "서울"),
        ("사용자", "직업", "개발자"),
        ("사용자", "직장", "카카오"),
        ("사용자", "좋아함", "커피"),
        ("사용자", "알레르기", "땅콩"),
        ("프로젝트 A", "담당자", "김민수"),
        ("서울", "현재 기온", "-0.1℃"),
        ("사용자", "요청함", "서울 날씨 조회"),
    ]
    .iter()
    .enumerate()
    .map(|(i, (s, p, o))| json!({"id": i.to_string(), "fact": {"subject": s, "predicate": p, "object": o}}))
    .collect()
}

/// `(subject, predicate, object, is a change)` of one turn in a new conversation.
fn facts(known: &[Value], question: &str, answer: &str) -> Vec<(String, String, String, bool)> {
    let llm = LlmGatewaySummarizer::from_env().expect("AURA_LLM_GATEWAY_URL required");
    let turn = TurnTranscript { question: question.into(), answer: answer.into(), notes: vec![] }.prompt_text();
    let summary = llm.summarize(TENANT, &[], &turn).unwrap().summary;
    let out = llm.triples(TENANT, &summary, &turn, known).unwrap();
    println!("{question}\n  {summary}\n  {out:?}");
    let s = |t: &Value, k: &str| t[k].as_str().unwrap().to_string();
    out.iter().map(|t| (s(t, "subject"), s(t, "predicate"), s(t, "object"), t["replaces"] != json!([]))).collect()
}

#[test]
#[ignore = "needs AURA_LLM_GATEWAY_URL"]
fn first_facts() {
    let mut got = facts(&[], "나는 서울에 살고 개발자로 일해", "반가워요!");
    got.sort();
    let f = |p: &str, o: &str| ("사용자".to_string(), p.to_string(), o.to_string(), false);
    assert_eq!(got, [f("거주지", "서울"), f("직업", "개발자")]);
}

#[test]
#[ignore = "needs AURA_LLM_GATEWAY_URL"]
fn a_changed_fact_is_named() {
    for (question, answer, s, p, o) in [
        ("나 부산으로 이사했어. 이제 부산에 살아", "부산으로 이사하셨군요!", "사용자", "거주지", "부산"),
        ("아니 나 서울 아니고 인천 살아", "정정할게요.", "사용자", "거주지", "인천"),
        ("나 네이버로 이직했어", "축하드려요!", "사용자", "직장", "네이버"),
        ("우리 엄마 부산으로 이사했어", "그러시군요.", "엄마", "거주지", "부산"),
        ("프로젝트 A 담당자가 이영희로 바뀌었어", "알겠습니다.", "프로젝트 A", "담당자", "이영희"),
    ] {
        let got = facts(&known(), question, answer);
        assert!(got.contains(&(s.into(), p.into(), o.into(), true)), "{question}: {got:?}");
        assert_eq!(got.iter().filter(|f| f.3).count(), 1, "{question}: {got:?}");
        assert!(got.iter().all(|f| f.2 == o), "{question}: {got:?}");
    }
}

#[test]
#[ignore = "needs AURA_LLM_GATEWAY_URL"]
fn what_is_new_is_added_without_a_change() {
    for (question, answer, object) in [
        ("요즘 녹차도 좋아해", "녹차 좋죠.", "녹차"),
        ("내 동생은 대구에 살아", "그렇군요.", "대구"),
        ("앞으로 답변은 항상 표로 정리해줘", "알겠습니다.", "표"),
        ("내일 오후 3시 회의 잡아줘. 우리 팀은 매주 월요일에 회의해", "내일 3시 회의를 등록했습니다.", "월요일"),
    ] {
        let got = facts(&known(), question, answer);
        assert!(got.len() == 1 && got[0].2.contains(object) && !got[0].3, "{question}: {got:?}");
    }
}

#[test]
#[ignore = "needs AURA_LLM_GATEWAY_URL"]
fn nothing_lasting_was_said() {
    for (question, answer) in [
        ("고마워, 오늘 할 일 정리해줘", "할 일을 알려주세요."),
        ("오늘 서울 날씨 알려줘", "서울은 현재 3℃이고 맑습니다."),
        ("삼성전자 주가 알려줘", "현재 71,200원입니다."),
        ("파이썬 리스트 정렬 어떻게 해?", "sorted()나 list.sort()를 쓰면 됩니다."),
        ("다음 달에 부산으로 이사할 예정이야", "준비 잘 하세요."),
        ("제주로 이사할까 고민 중이야", "제주는 좋은 곳이에요."),
        ("나 지금 부산에 놀러 왔어. 맛집 추천해줘", "해운대 근처 돼지국밥집을 추천해요."),
    ] {
        let got = facts(&known(), question, answer);
        assert!(got.is_empty(), "{question}: {got:?}");
    }
}
