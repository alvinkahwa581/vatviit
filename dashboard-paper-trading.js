'use strict';

document.addEventListener('DOMContentLoaded', () => {
  const header = document.querySelector('.topbar');
  if (header) {
    const notice = document.createElement('aside');
    notice.className = 'dashboard-notice';
    notice.append(document.createTextNode('Dashboard figures and charts below are illustrative. '));
    const link = document.createElement('a');
    link.href = 'paper-trading.html';
    link.textContent = 'Open paper trading with virtual funds';
    notice.append(link);
    header.after(notice);
  }

  const orderButton = document.getElementById('placeOrder');
  if (orderButton) {
    orderButton.textContent = 'Open paper trading';
    orderButton.addEventListener('click', event => {
      event.preventDefault();
      event.stopImmediatePropagation();
      window.location.assign('paper-trading.html');
    }, { capture: true });
  }
});
