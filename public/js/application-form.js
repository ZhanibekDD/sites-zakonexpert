(() => {
  'use strict';

  const form = document.getElementById('application-form-el');
  if (!form) return;
  const submit = form.querySelector('[type="submit"]');
  const status = document.getElementById('app-form-status');
  const fallback = document.getElementById('app-form-fallback');
  const success = document.getElementById('app-form-success');

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const fields = new FormData(form);
    const name = String(fields.get('name') || '').trim();
    const phone = String(fields.get('phone') || '').trim();
    fallback.classList.add('d-none');
    if (!name || !/^\d{10,15}$/.test(phone.replace(/\D/g, ''))) {
      status.textContent = 'Укажите имя и корректный номер телефона.';
      return;
    }
    if (!fields.has('consent')) {
      status.textContent = 'Подтвердите согласие на обработку данных.';
      return;
    }
    submit.disabled = true;
    status.textContent = 'Сохраняем заявку…';
    try {
      const attribution = window.ZE_getLeadAttribution?.() || {};
      const response = await fetch('/api/lead', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name, phone,
          issue: fields.get('bank'),
          question: fields.get('description'),
          page: location.pathname,
          source: attribution.source || '',
          campaign: attribution.campaign || '',
          consent: true,
        }),
      });
      if (!response.ok || (await response.json()).ok !== true) {
        throw new Error('Submission was not confirmed');
      }
      form.reset();
      form.classList.add('d-none');
      success.classList.remove('d-none');
      success.focus();
    } catch (_) {
      status.textContent = 'Не удалось подтвердить приём заявки. Попробуйте ещё раз или напишите нам.';
      fallback.classList.remove('d-none');
    } finally {
      submit.disabled = false;
    }
  });
})();
