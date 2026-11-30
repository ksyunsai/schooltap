(() => {
  'use strict';

  const phrases = {
    ko: {
      BOARD: [
        '{name} 어린이, 승차했어요.',
        '반가워요, {name} 어린이! 버스에 탔어요.',
        '{name} 어린이의 승차 태그, 잘 찍혔어요.',
        '딩동! {name} 어린이가 버스에 탔어요.',
        '{name} 어린이, 승차 기록을 남겼어요.',
        '승차 확인! {name} 어린이, 어서 와요.',
        '키링을 톡! {name} 어린이, 승차했어요.',
        '{name} 어린이의 승차 소식이 도착했어요.',
        '버스에서 만났네요! {name} 어린이, 승차 완료.',
        '{name} 어린이, 승차 명단에 이름을 올렸어요.',
        '안녕하세요, {name} 어린이! 승차를 확인했어요.',
        '이번 승차 태그의 주인공은 {name} 어린이예요.',
        '어서 와요! {name} 어린이의 승차를 기록했어요.',
        '{name} 어린이, 버스에 탄 시각을 기록했어요.',
        '승차 소식이에요. {name} 어린이가 탔어요.',
        '{name} 어린이, 버스에 탄 걸 확인했어요. 반가워요!',
        '반가운 이름이네요! {name} 어린이, 승차했어요.',
        '버스에 올라탄 {name} 어린이, 환영해요!',
        '승차 태그 성공! {name} 어린이, 반가워요.',
        '{name} 어린이, 승차 기록에 이름이 쏙 들어갔어요.'
      ],
      ALIGHT: [
        '{name} 어린이, 하차했어요.',
        '또 만나요, {name} 어린이! 버스에서 내렸어요.',
        '{name} 어린이의 하차 태그, 잘 찍혔어요.',
        '딩동! {name} 어린이가 버스에서 내렸어요.',
        '{name} 어린이, 하차 기록을 남겼어요.',
        '하차 확인! {name} 어린이, 다음에 만나요.',
        '키링을 톡! {name} 어린이, 하차했어요.',
        '{name} 어린이의 하차 소식이 도착했어요.',
        '다음에 또 봐요! {name} 어린이, 하차 완료.',
        '{name} 어린이, 하차 명단에 이름을 올렸어요.',
        '잘 가요, {name} 어린이! 하차를 확인했어요.',
        '이번 하차 태그의 주인공은 {name} 어린이예요.',
        '안녕, 또 만나요! {name} 어린이의 하차를 기록했어요.',
        '{name} 어린이, 버스에서 내린 시각을 기록했어요.',
        '하차 소식이에요. {name} 어린이가 내렸어요.',
        '{name} 어린이, 버스에서 내린 걸 확인했어요.',
        '톡 찍고 인사해요! {name} 어린이, 하차했어요.',
        '버스에서 내린 {name} 어린이, 또 만나요!',
        '하차 태그 성공! {name} 어린이, 잘 가요.',
        '{name} 어린이, 하차 기록에 이름이 쏙 들어갔어요.'
      ]
    },
    en: {
      BOARD: [
        '{name} is on board.',
        'Welcome aboard, {name}!',
        '{name} just got on the bus.',
        'Boarding tap recorded for {name}.',
        'Ding dong! {name} is on the bus.',
        'Good to see you, {name}! Your boarding tap is in.',
        'One little tap. {name} is on board!',
        'Hello, {name}! You just boarded the bus.',
        'Boarding confirmed. Welcome, {name}!',
        'Look who boarded the bus! It’s {name}.',
        '{name}, your bus boarding time is recorded.',
        'A tap and a hello! {name} is on board.',
        '{name} has checked in for this ride.',
        'Boarding news! {name} just got on.',
        'That was your boarding tap, {name}!',
        'We got your tap, {name}. You’re on the bus!',
        'Hop aboard! {name} is checked in.',
        'Say hello to {name}, who just boarded!',
        '{name}, your boarding tap came through.',
        'There’s {name} on the boarding list!'
      ],
      ALIGHT: [
        '{name} got off the bus.',
        'Goodbye, {name}! Your exit tap is in.',
        '{name} just stepped off the bus.',
        'Exit tap recorded for {name}.',
        'Ding dong! {name} is off the bus.',
        'See you next time, {name}! Exit confirmed.',
        'One little tap. {name} got off the bus!',
        'Bye for now, {name}! You just left the bus.',
        'Exit confirmed. See you, {name}!',
        'Look who just stepped off! It’s {name}.',
        '{name}, your bus exit time is recorded.',
        'A tap and a wave! {name} is off the bus.',
        '{name} has checked out of this ride.',
        'Bus update! {name} just got off.',
        'That was your exit tap, {name}!',
        'We got your tap, {name}. You’re off the bus!',
        'See you, {name}! Your bus exit is recorded.',
        'A little goodbye for {name}, who just got off!',
        '{name}, your exit tap came through.',
        'There’s {name} on the bus exit list!'
      ]
    }
  };

  function message(event, name, language, phraseIndex) {
    if (event !== 'BOARD' && event !== 'ALIGHT') return '';
    if (typeof name !== 'string' || !name.trim()) return '';
    const locale = typeof language === 'string' && /^en(?:-|$)/i.test(language) ? 'en' : 'ko';
    const pool = phrases[locale][event];
    const index = Number.isInteger(phraseIndex) && phraseIndex >= 0 && phraseIndex < pool.length
      ? phraseIndex : Math.floor(Math.random() * pool.length);
    return pool[index].replace('{name}', () => name.trim());
  }

  const api = Object.freeze({message});
  if (typeof window !== 'undefined') window.SchoolTapRideVoice = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
