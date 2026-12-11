-- ============================================================================
-- Platform features: mentor role, scholarships, session feedback loop,
-- transcripts, mentor accept/decline.
-- Run AFTER session_records_migration.sql. Safe to re-run.
-- ============================================================================

-- ── 1. A 'mentor' role: sees sessions, never money ──────────────────────────
alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles
  add constraint profiles_role_check check (role in ('user', 'admin', 'mentor'));

-- The session-record rules say a "mentor" author must be an admin. Mentors count too.
create or replace function public.session_actor_ok(p_actor uuid, p_role text, p_owner uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select case p_role
    when 'mentee' then p_actor = p_owner
    when 'mentor' then exists (
      select 1 from public.profiles where id = p_actor and role in ('admin', 'mentor'))
    else false
  end;
$$;

-- ── 2. Mentor accepts / declines a session ──────────────────────────────────
alter table public.bookings add column if not exists mentor_response text
  check (mentor_response in ('accepted', 'declined'));
alter table public.bookings add column if not exists mentor_response_at timestamptz;
alter table public.bookings add column if not exists mentor_response_note text;
alter table public.bookings add column if not exists mentor_response_by uuid
  references public.profiles(id) on delete set null;

-- ── 3. Scholarships & admissions (the chatbot answers ONLY from this) ───────
create table if not exists public.scholarships (
  id              uuid primary key default gen_random_uuid(),
  kind            text not null default 'scholarship' check (kind in ('scholarship', 'admission')),
  name_en         text not null,
  name_ar         text not null,
  provider        text not null,
  country         text not null,                 -- host country, or 'Multiple'
  level           text[] not null default '{}',  -- bachelor | master | phd | postdoc | any
  fields          text[] not null default '{}',  -- free tags; empty = any field
  funding_en      text,                          -- "Fully funded", "Tuition only" ...
  funding_ar      text,
  eligibility_en  text,
  eligibility_ar  text,
  requirements_en text,                          -- documents, tests (IELTS...), etc.
  requirements_ar text,
  deadline_note_en text,                         -- "Usually Oct-Nov": rolling dates change yearly
  deadline_note_ar text,
  official_url    text not null,
  egypt_eligible  boolean not null default true,
  verified_on     date,                          -- when a human last checked the official page
  published       boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists idx_scholarships_published on public.scholarships (published, kind);

alter table public.scholarships enable row level security;
drop policy if exists scholarships_public_read on public.scholarships;
create policy scholarships_public_read on public.scholarships
  for select using (published);
-- Writes: service role only (the admin API). No policies on purpose.

-- ── 4. Feedback loop after each session ─────────────────────────────────────
-- Client rates the session; mentor sees it, answers it, and says what they will
-- change. `loop_closed_at` is set when the mentor has responded.
create table if not exists public.session_feedback (
  id               uuid primary key default gen_random_uuid(),
  booking_id       uuid not null unique references public.bookings(id) on delete cascade,
  client_id        uuid not null references public.profiles(id) on delete cascade,
  rating           smallint not null check (rating between 1 and 5),
  helpful          text,         -- what helped
  improve          text,         -- what to improve
  next_goal        text,         -- what they want from the next session
  mentor_response  text,
  mentor_id        uuid references public.profiles(id) on delete set null,
  loop_closed_at   timestamptz,
  created_at       timestamptz not null default now(),
  constraint session_feedback_len check (
    char_length(coalesce(helpful, '')) <= 2000 and char_length(coalesce(improve, '')) <= 2000
    and char_length(coalesce(next_goal, '')) <= 2000 and char_length(coalesce(mentor_response, '')) <= 2000)
);
alter table public.session_feedback enable row level security;
drop policy if exists session_feedback_owner_read on public.session_feedback;
create policy session_feedback_owner_read on public.session_feedback
  for select using (client_id = auth.uid());
drop policy if exists session_feedback_staff_read on public.session_feedback;
create policy session_feedback_staff_read on public.session_feedback
  for select using (exists (
    select 1 from public.profiles p where p.id = auth.uid() and p.role in ('admin', 'mentor')));

-- ── 5. Transcripts ──────────────────────────────────────────────────────────
-- Shared with the client only once the mentor publishes it.
create table if not exists public.session_transcripts (
  id            uuid primary key default gen_random_uuid(),
  booking_id    uuid not null references public.bookings(id) on delete cascade,
  status        text not null default 'processing' check (status in ('processing', 'ready', 'failed')),
  language      text,
  body          text,
  audio_path    text,
  error         text,
  published     boolean not null default false,
  created_by    uuid references public.profiles(id) on delete set null,
  created_at    timestamptz not null default now()
);
create index if not exists idx_session_transcripts_booking on public.session_transcripts (booking_id, created_at desc);
alter table public.session_transcripts enable row level security;
drop policy if exists session_transcripts_owner_read on public.session_transcripts;
create policy session_transcripts_owner_read on public.session_transcripts
  for select using (
    published and status = 'ready'
    and exists (select 1 from public.bookings b where b.id = booking_id and b.user_id = auth.uid()));
drop policy if exists session_transcripts_staff_read on public.session_transcripts;
create policy session_transcripts_staff_read on public.session_transcripts
  for select using (exists (
    select 1 from public.profiles p where p.id = auth.uid() and p.role in ('admin', 'mentor')));

-- Private bucket for session audio. Audio is deleted right after transcription.
do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public) values ('session-audio', 'session-audio', false)
    on conflict (id) do nothing;
  end if;
end $$;

-- ── 6. Seed: well-known programmes. Dates are NOTES, not promises. ──────────
-- Each row points to the official page; verified_on is left null until a human
-- checks it. The chatbot tells people to confirm on the official link.
insert into public.scholarships
  (kind, name_en, name_ar, provider, country, level, fields, funding_en, funding_ar,
   eligibility_en, eligibility_ar, requirements_en, requirements_ar,
   deadline_note_en, deadline_note_ar, official_url)
select * from (values
  ('scholarship','Chevening Scholarship','منحة شيفنينج','UK Foreign, Commonwealth & Development Office','United Kingdom',
   array['master'], array[]::text[], 'Fully funded: tuition, living stipend, flights', 'ممولة بالكامل: مصاريف دراسية، مصروف معيشة، تذاكر طيران',
   'Citizens of eligible countries incl. Egypt; at least 2 years work experience; return to home country for 2 years after', 'مواطنو الدول المؤهلة ومنها مصر؛ سنتين خبرة عمل على الأقل؛ العودة لبلدك سنتين بعد الدراسة',
   'Online application, 4 essays, 2 references, offers from UK universities, English proficiency', 'طلب أونلاين، 4 مقالات، خطابين توصية، قبول من جامعات بريطانية، إثبات لغة إنجليزية',
   'Applications usually open around August and close around early November', 'التقديم غالباً بيفتح حوالي أغسطس وبيقفل أوائل نوفمبر','https://www.chevening.org'),
  ('scholarship','Fulbright Foreign Student Program','برنامج فولبرايت','U.S. Department of State','United States',
   array['master','phd'], array[]::text[], 'Funded: tuition, living, health insurance, travel (varies)', 'تمويل: مصاريف، معيشة، تأمين صحي، سفر (بيختلف)',
   'Egyptian citizens with a bachelor degree; applied through the Fulbright Commission in Egypt', 'مصريين حاصلين على بكالوريوس؛ التقديم عن طريق لجنة فولبرايت في مصر',
   'Application, essays, recommendations, transcripts, English test (TOEFL/IELTS) and GRE/GMAT for some fields', 'طلب، مقالات، توصيات، شهادات، امتحان لغة وأحياناً GRE/GMAT',
   'Egypt cycle usually opens in spring-summer; confirm exact date with the Fulbright Commission in Egypt', 'الدورة في مصر عادة بتفتح في الربيع أو الصيف؛ اتأكد من اللجنة','https://eg.usembassy.gov/education-culture/fulbright-program/'),
  ('scholarship','DAAD Scholarships','منح DAAD','German Academic Exchange Service (DAAD)','Germany',
   array['master','phd'], array[]::text[], 'Monthly stipend, health insurance, travel allowance (varies by programme)', 'مصروف شهري، تأمين صحي، بدل سفر (حسب البرنامج)',
   'Varies by programme; many open to Egyptian graduates with strong academic record', 'بتختلف حسب البرنامج؛ كتير منها مفتوح للمصريين المتفوقين',
   'Motivation letter, CV, references, degree certificates, language proof (English or German)', 'خطاب دافع، سيرة ذاتية، توصيات، شهادات، إثبات لغة',
   'Most calls close between August and November; check the DAAD database for your programme', 'أغلب الدورات بتقفل بين أغسطس ونوفمبر','https://www.daad.de/en/study-and-research-in-germany/scholarships/'),
  ('scholarship','Erasmus Mundus Joint Masters','إيراسموس موندوس للماجستير','European Commission','Multiple (Europe)',
   array['master'], array[]::text[], 'Often fully funded: tuition, travel, living allowance', 'غالباً ممولة بالكامل',
   'Open to students worldwide incl. Egypt; each master programme sets its own admission rules', 'مفتوحة لطلاب العالم ومنهم مصر؛ كل برنامج له شروطه',
   'Apply directly to each programme: CV, motivation letter, transcripts, references, language test', 'التقديم مباشرة لكل برنامج',
   'Deadlines are set per programme, mostly between October and January', 'المواعيد بتختلف لكل برنامج غالباً من أكتوبر ليناير','https://erasmus-plus.ec.europa.eu/opportunities/opportunities-for-individuals/students/erasmus-mundus-joint-masters'),
  ('scholarship','Gates Cambridge Scholarship','منحة جيتس كامبريدج','Gates Cambridge Trust','United Kingdom',
   array['master','phd'], array[]::text[], 'Fully funded', 'ممولة بالكامل',
   'Outstanding applicants from outside the UK applying to a postgraduate degree at Cambridge', 'متقدمين متميزين من خارج بريطانيا لدراسات عليا في كامبريدج',
   'Apply to Cambridge and tick the scholarship box; references, research proposal for PhD', 'التقديم لجامعة كامبريدج مع اختيار المنحة',
   'Deadlines follow Cambridge: usually October (US) or December (rest of world)', 'بتتبع مواعيد كامبريدج: أكتوبر أو ديسمبر','https://www.gatescambridge.org'),
  ('scholarship','Turkiye Burslari','منحة تركيا (Türkiye Bursları)','Government of Türkiye','Türkiye',
   array['bachelor','master','phd'], array[]::text[], 'Fully funded: tuition, housing, monthly stipend, flights, Turkish course', 'ممولة بالكامل',
   'International students; age and GPA limits apply per level', 'طلاب دوليين؛ في حدود سن ومعدل لكل مرحلة',
   'Online application, transcripts, ID, references; interview for shortlisted', 'تقديم أونلاين، شهادات، مقابلة للمرشحين',
   'Applications usually run January to February', 'التقديم عادة من يناير لفبراير','https://turkiyeburslari.gov.tr'),
  ('scholarship','Stipendium Hungaricum','منحة المجر Stipendium Hungaricum','Tempus Public Foundation','Hungary',
   array['bachelor','master','phd'], array[]::text[], 'Tuition-free plus monthly stipend and housing support', 'دراسة مجانية ومصروف شهري ودعم سكن',
   'Egyptian applicants applying through the national nomination', 'مصريين عن طريق الترشيح الوطني',
   'Online application, motivation letter, transcripts, language proof, nomination via the Egyptian authority', 'طلب أونلاين، خطاب دافع، شهادات، لغة، ترشيح محلي',
   'Applications usually open in January and close mid-January to February', 'غالباً يناير لفبراير','https://stipendiumhungaricum.hu'),
  ('scholarship','Global Korea Scholarship (GKS)','منحة كوريا العالمية','NIIED, Korea','South Korea',
   array['bachelor','master','phd'], array[]::text[], 'Fully funded incl. language year, stipend, flights', 'ممولة بالكامل',
   'Age and GPA limits; apply via Korean embassy or directly to selected universities', 'حدود سن ومعدل؛ التقديم عن طريق السفارة أو الجامعات',
   'Application form, study plan, recommendations, transcripts, language proof', 'طلب، خطة دراسة، توصيات، شهادات',
   'Embassy track usually Feb-March; university track about Sept-Oct', 'مسار السفارة فبراير-مارس، ومسار الجامعات سبتمبر-أكتوبر','https://www.studyinkorea.go.kr'),
  ('scholarship','Swedish Institute Scholarships for Global Professionals','منحة المعهد السويدي','Swedish Institute','Sweden',
   array['master'], array[]::text[], 'Full tuition, living allowance, travel grant', 'مصاريف كاملة وبدل معيشة وسفر',
   'Citizens of eligible countries incl. Egypt; 3,000+ hours of work or leadership experience', 'مواطنو دول مؤهلة منها مصر؛ خبرة عمل أو قيادة',
   'Admission to a Swedish master programme plus SI application, motivation, references', 'قبول في برنامج ماجستير سويدي + طلب المنحة',
   'Usually opens in October and closes around early February', 'غالباً من أكتوبر لحوالي أوائل فبراير','https://si.se/en/apply/scholarships/'),
  ('scholarship','Australia Awards','منح أستراليا','Australian Government','Australia',
   array['master'], array[]::text[], 'Fully funded', 'ممولة بالكامل',
   'Only for countries on the programme list; check whether Egypt is included in the current round', 'دول معينة بس؛ اتأكد إن مصر مشمولة في الدورة الحالية',
   'Check official page', 'راجع الصفحة الرسمية',
   'Varies by country and year', 'بتختلف','https://www.dfat.gov.au/people-people/australia-awards'),
  ('admission','Admissions guide: applying to a UK master''s','دليل التقديم لماجستير في بريطانيا','General','United Kingdom',
   array['master'], array[]::text[], 'Self-funded unless you win a scholarship', 'تمويل ذاتي أو منحة',
   'Bachelor degree with typically 2:1 equivalent (check each university); Egyptian GPA converted by the university', 'بكالوريوس بمعدل جيد؛ الجامعة بتحول المعدل',
   'Online application via university portal or UCAS (postgraduate varies), CV, personal statement, 2 references, transcripts, IELTS/TOEFL', 'تقديم أونلاين، سيرة ذاتية، personal statement، توصيات، شهادات، IELTS/TOEFL',
   'Most universities accept rolling applications; apply by January for the September intake and earlier if you need a scholarship', 'أغلب الجامعات rolling؛ قدم قبل يناير لدفعة سبتمبر',
   'https://www.ucas.com/postgraduate'),
  ('admission','Admissions guide: applying to a US graduate programme','دليل التقديم لدراسات عليا في أمريكا','General','United States',
   array['master','phd'], array[]::text[], 'Assistantships and fellowships are common for PhD; master is often self-funded', 'PhD غالباً ممول؛ الماجستير غالباً تمويل ذاتي',
   'Bachelor degree; requirements differ per programme', 'بكالوريوس؛ الشروط بتختلف',
   'Statement of purpose, 3 recommendation letters, transcripts, TOEFL/IELTS, GRE/GMAT where required, application fee', 'SOP، 3 توصيات، شهادات، TOEFL/IELTS، GRE عند الطلب',
   'Fall intake deadlines are typically December to February; some programmes earlier', 'دفعة الخريف: ديسمبر لفبراير',
   'https://educationusa.state.gov'),
  ('scholarship','MEXT Japanese Government Scholarship','منحة الحكومة اليابانية MEXT','Ministry of Education (MEXT), Japan','Japan',
   array['bachelor','master','phd'], array[]::text[], 'Fully funded: tuition, monthly allowance, return flights (varies by track)', 'ممولة: مصاريف دراسية، مصروف شهري، تذاكر طيران (حسب المسار)',
   'Egyptian nationals within the age limit of the chosen track; applied through the Embassy of Japan in Egypt or directly through a university (track-dependent)', 'مصريين ضمن الحد الأقصى للسن حسب المسار؛ التقديم عن طريق السفارة اليابانية في مصر أو الجامعة (حسب المسار)',
   'Application form, academic transcripts, recommendation, study plan or research proposal, exams/interview and Japanese or English language requirements by track', 'استمارة، شهادات، توصية، خطة دراسة أو بحث، امتحانات/مقابلة، ولغة حسب المسار',
   'Embassy track usually opens in spring; university tracks vary. Confirm with the Embassy of Japan in Egypt', 'مسار السفارة غالباً بيفتح في الربيع؛ مسارات الجامعات بتختلف؛ اتأكد من السفارة اليابانية','https://www.studyinjapan.go.jp/en/planning/scholarships/'),
  ('scholarship','Chinese Government Scholarship (CSC)','منحة الحكومة الصينية CSC','China Scholarship Council','China',
   array['bachelor','master','phd'], array[]::text[], 'Commonly covers tuition, accommodation and a monthly stipend (varies by type)', 'غالباً بتغطي المصاريف والسكن ومصروف شهري (بيختلف حسب النوع)',
   'International students under the age limit for the level; apply through the CSC portal and a chosen university', 'طلاب دوليين ضمن حد السن للمرحلة؛ التقديم عن طريق بوابة CSC وجامعة مختارة',
   'Online application, passport, transcripts, recommendation letters, study plan, language proof, medical form', 'تقديم أونلاين، جواز سفر، شهادات، توصيات، خطة دراسة، إثبات لغة، فحص طبي',
   'Many calls close between January and April; confirm on the official page', 'أغلب الدورات بتقفل من يناير لأبريل؛ راجع الصفحة الرسمية','https://www.campuschina.org'),
  ('scholarship','Eiffel Excellence Scholarship','منحة إيفل للتميز','Campus France / French Ministry for Europe and Foreign Affairs','France',
   array['master','phd'], array[]::text[], 'Monthly allowance plus travel and insurance support (not tuition)', 'مصروف شهري مع دعم سفر وتأمين (مش مصاريف دراسية)',
   'Candidates are nominated by a French higher-education institution; you cannot apply directly. Age limits apply', 'المرشح بيتم ترشيحه من مؤسسة تعليم عالي فرنسية؛ مفيش تقديم مباشر؛ في حد أقصى للسن',
   'Admission or application to a French institution that nominates you; strong academic record', 'قبول أو تقديم في مؤسسة فرنسية بتقوم بترشيحك؛ سجل أكاديمي قوي',
   'Institutions nominate in the autumn; ask your target institution early', 'المؤسسات بترشح في الخريف؛ اسأل المؤسسة بدري','https://www.campusfrance.org/en/eiffel-scholarship-program-of-excellence'),
  ('scholarship','Swiss Government Excellence Scholarships','المنح الممتازة للحكومة السويسرية','Swiss Confederation (SERI)','Switzerland',
   array['phd','postdoc'], array[]::text[], 'Monthly stipend, tuition exemption, housing and insurance support', 'مصروف شهري، إعفاء من المصاريف، دعم سكن وتأمين',
   'Research-focused: usually requires a Swiss professor willing to supervise; open to eligible countries, check whether Egypt is on the current list', 'للبحث غالباً؛ محتاج بروفيسور سويسري يشرف عليك؛ اتأكد إن مصر في قائمة الدول الحالية',
   'Research proposal, supervisor letter, CV, transcripts, references', 'مقترح بحث، خطاب المشرف، سيرة ذاتية، شهادات، توصيات',
   'Applications usually go through the Swiss embassy or directly, with autumn deadlines; confirm on the official page', 'التقديم غالباً عن طريق السفارة أو مباشر ومواعيده في الخريف؛ راجع الصفحة','https://www.sbfi.admin.ch/scholarships_eng'),
  ('scholarship','Vanier Canada Graduate Scholarships','منحة فانييه كندا','Government of Canada','Canada',
   array['phd'], array[]::text[], 'Annual award for 3 years of doctoral study', 'منحة سنوية لمدة 3 سنين دكتوراه',
   'International students are eligible but must be nominated by a Canadian university; you cannot apply directly', 'الطلاب الدوليين مؤهلين بس الجامعة الكندية هي اللي بترشحك؛ مفيش تقديم مباشر',
   'Offer or application to a Canadian PhD programme, nomination by the university, leadership and research record', 'قبول أو تقديم لدكتوراه في كندا، ترشيح من الجامعة، قيادة وسجل بحثي',
   'University nomination deadlines fall in the autumn; ask the graduate office', 'مواعيد ترشيح الجامعة في الخريف؛ اسأل مكتب الدراسات العليا','https://vanier.gc.ca'),
  ('admission','Admissions guide: applying to a German university','دليل التقديم لجامعة ألمانية','General','Germany',
   array['bachelor','master'], array[]::text[], 'Public universities charge little or no tuition (semester fees apply); you must show living costs (blocked account) for the visa', 'الجامعات الحكومية مصاريفها قليلة أو معدومة (في رسوم فصلية)؛ لازم تثبت تكاليف المعيشة (blocked account) للفيزا',
   'Bachelor: Egyptian Thanaweya Amma alone often needs a preparatory year (Studienkolleg) or university years completed; Master: relevant bachelor degree, check each programme. Use the DAAD database and uni-assist', 'بكالوريوس: الثانوية العامة لوحدها غالباً بتحتاج Studienkolleg أو سنين جامعة؛ ماجستير: بكالوريوس مناسب وراجع كل برنامج. استخدم قاعدة DAAD و uni-assist',
   'Certificates with certified translations, language proof (IELTS/TOEFL or TestDaF/DSH for German-taught), CV, motivation letter, APS certificate for Egyptian applicants, application via the university or uni-assist', 'شهادات مترجمة ومصدقة، إثبات لغة (IELTS/TOEFL أو TestDaF/DSH)، سيرة ذاتية، خطاب دافع، شهادة APS للمصريين، التقديم عن طريق الجامعة أو uni-assist',
   'Winter semester deadlines are often May to July (some January to March); summer semester around November to January', 'الفصل الشتوي غالباً مايو لـ يوليو (بعضها يناير لمارس)؛ الصيفي نوفمبر لـ يناير',
   'https://www.study-in-germany.de/en/'),
  ('admission','Admissions guide: applying to a Canadian university','دليل التقديم لجامعة كندية','General','Canada',
   array['bachelor','master','phd'], array[]::text[], 'Mostly self-funded; graduate students may receive research or teaching assistantships', 'غالباً تمويل ذاتي؛ طلاب الدراسات العليا ممكن ياخدوا assistantship',
   'Requirements differ by province and programme; master and PhD usually need a relevant degree and, for research degrees, a supervisor', 'الشروط بتختلف حسب المقاطعة والبرنامج؛ ماجستير ودكتوراه محتاجين درجة مناسبة وغالباً مشرف',
   'Transcripts, language proof (IELTS/TOEFL), statement of purpose, references, CV; a study permit after acceptance', 'شهادات، إثبات لغة، statement of purpose، توصيات، سيرة ذاتية؛ تصريح دراسة بعد القبول',
   'Fall intake deadlines usually run from December to March; check each university', 'دفعة الخريف غالباً من ديسمبر لمارس؛ راجع كل جامعة',
   'https://www.educanada.ca/')
) as v(kind, name_en, name_ar, provider, country, level, fields, funding_en, funding_ar,
       eligibility_en, eligibility_ar, requirements_en, requirements_ar,
       deadline_note_en, deadline_note_ar, official_url)
where not exists (select 1 from public.scholarships s where s.name_en = v.name_en);
