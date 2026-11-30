const THREAD_NAME_FORMAT = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  dateStyle: "full",
});

/** 감사일기 스레드 이름. 한국 날짜와 요일이다. (예: "2026년 11월 30일 월요일") */
export function buildGratitudeThreadName(referenceMs: number): string {
  return THREAD_NAME_FORMAT.format(referenceMs);
}
