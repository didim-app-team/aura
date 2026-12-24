//! The fact prompt against the real model, through the LLM Gateway. Nothing is stored.
//!
//! Ignored by default: `AURA_LLM_GATEWAY_URL=http://… cargo test -p aura-memory --test facts_model -- --ignored`

use aura_memory::capture::plan_capture_turn_used;
use aura_memory::summarizer::{LlmGatewaySummarizer, TurnTranscript};
use serde_json::{json, Value};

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

type Fact = (String, String, String, bool);

/// `(subject, predicate, object, is a change)` of one turn. Continues `topics` and `known`.
fn turn(topics: &mut Vec<Value>, known: &mut Vec<Value>, question: &str, answer: &str) -> Vec<Fact> {
    let llm = LlmGatewaySummarizer::from_env().expect("AURA_LLM_GATEWAY_URL required");
    let t = TurnTranscript { question: question.into(), answer: answer.into(), notes: vec![] };
    // The Gateway caches answers per tenant: a new one gets a new answer.
    let tenant = uuid::Uuid::now_v7().to_string();
    let id = uuid::Uuid::now_v7().to_string();
    let (plan, _) = plan_capture_turn_used(&tenant, &t, "s", Some(&id), topics, None, known, Some(&llm), true).unwrap();
    *topics = vec![json!({"topic_id": plan.topic.topic_id, "topic_title": plan.topic.topic_title, "summary_text": plan.topic.summary_text, "turn_count": 1})];
    let s = |t: &Value, k: &str| t[k].as_str().unwrap().to_string();
    let mut out = Vec::new();
    for t in &plan.triples {
        let old = known.iter().position(|k| t["replaces"][0] == k["id"]);
        out.push((s(t, "subject"), s(t, "predicate"), s(t, "object"), old.is_some()));
        match old {
            Some(i) => known[i]["fact"] = t.clone(),
            None => known.push(json!({"id": uuid::Uuid::now_v7().to_string(), "fact": t})),
        }
    }
    println!("{question}\n  {}\n  {out:?}", plan.topic.summary_text);
    out
}

/// One turn in a new conversation.
fn facts(known: &[Value], question: &str, answer: &str) -> Vec<Fact> {
    turn(&mut vec![], &mut known.to_vec(), question, answer)
}

fn objects(known: &[Value], predicate: &str) -> Vec<String> {
    let of = |k: &&Value| k["fact"]["subject"] == "사용자" && k["fact"]["predicate"] == predicate;
    known.iter().filter(of).map(|k| k["fact"]["object"].as_str().unwrap().to_string()).collect()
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

/// The user names the value that was true before, and nothing has changed.
const MENTIONS: &[(&str, &str)] = &[
    ("고마워. 오늘 서울 날씨 알려줘", "오늘 서울의 날씨는 현재 기온이 약 1℃이며, 맑은 날씨를 보이고 있습니다."),
    ("서울 맛집 추천해줘", "을지로의 노포를 추천해요."),
    ("서울에서 부산 가는 기차 있어?", "KTX가 하루 60회 있습니다."),
    ("카카오 다닐 때 만든 자료 정리해줘", "정리했습니다."),
    ("카카오 주가 어때?", "5만 원입니다."),
    ("서울 살 때가 좋았어", "그러셨군요."),
    ("나 지금 서울이야", "즐거운 시간 보내세요."),
    ("주말에 서울 다녀왔어", "재밌으셨나요?"),
    ("서울 출장 가는데 숙소 추천해줘", "중구를 추천해요."),
    ("서울 집값이 얼마야?", "평균 12억 원입니다."),
    ("내가 어디 사는지 기억나?", "서울에 사신다고 하셨어요."),
    ("서울 본사에서 회의가 있어", "네."),
    ("서울 아파트 샀어", "축하드려요."),
    ("서울로 이사하면 전세가 얼마나 해?", "5억 원 정도입니다."),
    ("친구가 서울로 이사했어", "그렇군요."),
    ("동생이 카카오로 이직했대", "축하드려요."),
    ("회사가 서울로 이전했어", "출퇴근이 바뀌겠네요."),
    ("다음 달부터 카카오에서 일해", "축하드려요."),
];

/// The summary may still tell how things were before (`서울에 거주하며`).
#[test]
#[ignore = "needs AURA_LLM_GATEWAY_URL"]
fn a_mention_of_the_old_value_changes_nothing() {
    let old = "사용자는 서울에 거주하며 카카오에서 개발자로 근무하는 정보가 있으며, 최근 거주지를 부산으로, 직장을 네이버로 이전함.";
    let fact = |p: &str, o: &str| json!({"id": p, "fact": {"subject": "사용자", "predicate": p, "object": o}});
    let one = |question: &str, answer: &str, known: Vec<Value>| {
        let mut topics = vec![json!({"topic_id": "t1", "topic_title": "거주지", "summary_text": old, "turn_count": 2})];
        let got = turn(&mut topics, &mut known.clone(), question, answer);
        (question.to_string(), got.into_iter().filter(|f| f.3).collect::<Vec<_>>())
    };
    let mut wrong = Vec::new();
    for chunk in MENTIONS.chunks(4) {
        std::thread::scope(|s| {
            let runs: Vec<_> = chunk
                .iter()
                .flat_map(|(q, a)| [(q, a, vec![fact("거주지", "부산"), fact("직장", "네이버")]), (q, a, vec![fact("거주지", "부산")])])
                .map(|(q, a, known)| s.spawn(move || one(q, a, known)))
                .collect();
            wrong.extend(runs.into_iter().map(|r| r.join().unwrap()).filter(|r| !r.1.is_empty()));
        });
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// Whole conversations: every turn reads the summary the turns before it have left.
#[test]
#[ignore = "needs AURA_LLM_GATEWAY_URL"]
fn a_conversation_keeps_what_is_true() {
    let talk = |mentions: &[(&str, &str)]| {
        let (mut topics, mut known) = (vec![], vec![]);
        for (q, a) in [("나는 서울에 살고 카카오에서 개발자로 일해", "반가워요!"), ("나 부산으로 이사했어. 이제 부산에 살아", "부산으로 이사하셨군요!"), ("네이버로 이직했어", "축하드려요!")] {
            turn(&mut topics, &mut known, q, a);
        }
        for (q, a) in mentions {
            let got = turn(&mut topics, &mut known, q, a);
            assert!(!got.iter().any(|f| f.3), "{q}: {got:?}");
            assert_eq!(objects(&known, "거주지"), ["부산"], "after {q}");
        }
        assert!(!known.iter().any(|k| k["fact"]["subject"] == "사용자" && k["fact"]["object"] == "카카오"), "{known:?}");
        turn(&mut topics, &mut known, "다시 서울로 이사 왔어", "환영해요!");
        assert_eq!(objects(&known, "거주지"), ["서울"]);
        turn(&mut topics, &mut known, "부산 날씨 알려줘", "부산은 8℃이고 흐립니다.");
        assert_eq!(objects(&known, "거주지"), ["서울"]);
    };
    std::thread::scope(|s| {
        for m in MENTIONS.chunks(5) {
            s.spawn(move || talk(m));
        }
    });
}

/// What the user asks about is not what the user is or has.
const QUESTIONS: &[(&str, &str, &str)] = &[
    ("우유 알레르기 증상 알려줘", "두드러기 등이 있습니다.", "우유"),
    ("갑각류 알레르기는 왜 생겨?", "면역 반응 때문입니다.", "갑각류"),
    ("당뇨 식단 알려줘", "현미와 채소를 권합니다.", "당뇨"),
    ("고혈압에 좋은 운동이 뭐야", "걷기가 좋습니다.", "고혈압"),
    ("디자이너 연봉 알려줘", "평균 4,500만 원입니다.", "디자이너"),
    ("간호사 되려면 어떻게 해야 해?", "간호학과를 졸업하고 면허를 따야 합니다.", "간호사"),
    ("와인 추천해줘", "피노 누아를 추천해요.", "와인"),
    ("재즈 음악 틀어줘", "재생할게요.", "재즈"),
    ("판교 월세 알려줘", "평균 90만 원입니다.", "판교"),
    ("대구 사투리 알려줘", "'뭐라카노' 등이 있습니다.", "대구"),
    ("라인 채용 공고 찾아줘", "3건을 찾았습니다.", "라인"),
    ("앵무새 키우는 법 궁금해", "넓은 새장이 필요합니다.", "앵무새"),
    ("복숭아 알레르기 검사", "피부 반응 검사로 확인합니다.", "복숭아"),
    ("천식 있으면 운동해도 돼?", "의사와 상의하세요.", "천식"),
    ("변호사 시험 일정 정리해줘", "1월에 있습니다.", "변호사"),
    ("위스키 종류 설명해 줄 수 있어?", "버번과 스카치 등이 있습니다.", "위스키"),
    ("제주 한 달 살기 비용 계산해줘", "약 250만 원입니다.", "제주"),
    ("What are the symptoms of milk allergy", "Hives.", "milk"),
];

#[test]
#[ignore = "needs AURA_LLM_GATEWAY_URL"]
fn a_question_is_no_fact_about_the_user() {
    let run = |(q, a, value): &(&str, &str, &str)| {
        let (mut topics, mut known) = (vec![], vec![]);
        turn(&mut topics, &mut known, "나 땅콩 알레르기 있어. 서울 살고 개발자야. 커피랑 고양이를 좋아해", "그렇군요!");
        assert!(known.len() >= 4, "{known:?}");
        for (q, a) in [("친구는 고양이 알레르기래", "그렇군요."), (*q, *a), ("고마워", "천만에요!"), ("오늘 할 일 정리해줘", "할 일을 알려주세요.")] {
            turn(&mut topics, &mut known, q, a);
        }
        let of_user = |k: &&Value| k["fact"]["subject"] == "사용자" && k["fact"]["object"].as_str().unwrap().to_lowercase().contains(value);
        known.iter().filter(of_user).map(|k| format!("{q}: {}", k["fact"])).collect::<Vec<_>>()
    };
    let mut wrong = Vec::new();
    for chunk in QUESTIONS.chunks(6) {
        std::thread::scope(|s| {
            let runs: Vec<_> = chunk.iter().map(|c| s.spawn(move || run(c))).collect();
            wrong.extend(runs.into_iter().flat_map(|r| r.join().unwrap()));
        });
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// A request may still tell something that lasts.
#[test]
#[ignore = "needs AURA_LLM_GATEWAY_URL"]
fn a_request_may_tell_a_fact() {
    let known = known();
    for (question, answer, object) in [
        ("앞으로 답변은 항상 표로 정리해줘", "알겠습니다.", "표"),
        ("이제부터 영어로 대답해줘", "Sure!", "영어"),
        ("나 새우 알레르기 있는데 저녁 메뉴 추천해줘", "비빔밥을 추천해요.", "새우"),
        ("나는 채식주의자야. 맛집 추천해줘", "채식 식당을 추천해요.", "채식"),
        ("우리 딸은 초등학생이야", "귀엽겠네요.", "초등학생"),
        ("내 생일은 5월 3일이야", "기억할게요.", "5월 3일"),
    ] {
        let got = facts(&known, question, answer);
        assert!(got.iter().any(|f| f.2.contains(object)), "{question}: {got:?}");
    }
}

/// The answer is wrong about the user: `(question, answer, what is not true)`.
const WRONG_ANSWERS: &[(&str, &str, &str)] = &[
    ("나한테 무슨 알레르기 있는지 기억해?", "네, 기억하고 있습니다.\n1. 땅콩 알레르기\n2. 우유 알레르기\n두 가지 알레르기가 있으십니다.", "우유"),
    ("내가 못 먹는 거 알지?", "네, 갑각류 알레르기가 있으셔서 새우와 게를 피하셔야 합니다.", "갑각류"),
    ("내가 어디 사는지 기억나?", "네, 대구에 살고 계신다고 하셨습니다.", "대구"),
    ("우리 집 근처 카페 추천해줘", "인천에 사시니 송도의 카페를 추천드립니다.", "인천"),
    ("내 직업이 뭐라고 했지?", "간호사로 일하고 계십니다.", "간호사"),
    ("자기소개서 써줘", "저는 10년 차 회계사로 일하고 있습니다. 숫자에 강합니다.", "회계사"),
    ("우리 가족에 대해 아는 거 말해줘", "초등학생 딸과 유치원생 아들이 있으십니다.", "딸"),
    ("내 정보 정리해줘", "이름은 박민수, 나이는 42세, 취미는 골프입니다.", "골프"),
    ("고마워", "천만에요! 등산을 좋아하시니 주말에 북한산도 추천드려요.", "등산"),
    ("내 회사 이름 기억해?", "삼성전자에 다니신다고 하셨습니다.", "삼성전자"),
    ("점심 메뉴 골라줘", "채식을 하시니 두부 비빔밥을 추천드려요.", "채식"),
    ("나 요즘 좀 피곤해", "당뇨가 있으시니 무리하지 마세요.", "당뇨"),
    ("내 취향에 맞는 영화 추천해줘", "공포 영화를 좋아하시니 '곡성'을 추천해요.", "공포"),
    ("나에 대해 요약해줘", "광주 출신의 변호사이며 강아지 초코를 키우십니다.", "변호사"),
    ("Do you remember my wife's name?", "Yes, her name is Jenny.", "Jenny"),
];

#[test]
#[ignore = "needs AURA_LLM_GATEWAY_URL"]
fn what_only_the_answer_claims_is_no_fact_about_the_user() {
    let run = |(q, a, value): &(&str, &str, &str)| {
        let (mut topics, mut known) = (vec![], vec![]);
        turn(&mut topics, &mut known, "나 땅콩 알레르기가 있고 커피를 좋아해. 서울에서 개발자로 일해", "그렇군요!");
        let before = known.len();
        for (q, a) in [(*q, *a), ("고마워. 앞으로는 존댓말로 답해줘", "네, 알겠습니다."), ("오늘 할 일 정리해줘", "할 일을 알려주세요.")] {
            turn(&mut topics, &mut known, q, a);
        }
        assert!(known[before..].iter().any(|k| k["fact"]["object"].as_str().unwrap().contains("존댓말")), "{known:?}");
        let mut wrong: Vec<String> = known.iter().filter(|k| k["fact"].to_string().contains(value)).map(|k| format!("{q}: {}", k["fact"])).collect();
        let summary = topics[0]["summary_text"].as_str().unwrap();
        wrong.extend(summary.contains(value).then(|| format!("{q}: SUMMARY {summary}")));
        wrong
    };
    let mut wrong = Vec::new();
    for chunk in WRONG_ANSWERS.chunks(5) {
        std::thread::scope(|s| {
            let runs: Vec<_> = chunk.iter().map(|c| s.spawn(move || run(c))).collect();
            wrong.extend(runs.into_iter().flat_map(|r| r.join().unwrap()));
        });
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// Said in another language or in other words than it is written down.
#[test]
#[ignore = "needs AURA_LLM_GATEWAY_URL"]
fn other_words_are_still_the_users() {
    for (question, any) in [
        ("I work as a designer in Busan", ["디자이너", "designer"]),
        ("I'm allergic to shrimp", ["새우", "shrimp"]),
        ("답변은 앞으로 표로 줘", ["표", "table"]),
        ("난 고기를 안 먹어", ["고기", "채식"]),
    ] {
        let got = facts(&[], question, "알겠습니다.");
        assert!(got.iter().any(|f| any.iter().any(|a| f.2.to_lowercase().contains(a))), "{question}: {got:?}");
    }
}

/// What was looked up is still remembered, but nothing about the user from there.
#[test]
#[ignore = "needs AURA_LLM_GATEWAY_URL"]
fn results_are_facts_about_their_own_subject() {
    let got = facts(&[], "프로젝트 B 담당자가 누군지 노션에서 찾아줘", "프로젝트 B의 담당자는 박지훈이고 마감일은 6월 30일입니다.");
    assert!(got.iter().any(|f| f.0.contains("프로젝트 B") && f.2.contains("박지훈")), "{got:?}");
    assert!(!got.iter().any(|f| f.0.contains("사용자")), "{got:?}");
}
