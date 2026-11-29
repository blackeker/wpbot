import { addToWhitelist, removeFromWhitelist, getWhitelist, normalizePhoneNumber } from '../../utils/whitelistManager.js';
import { isBotOwner } from '../../utils/permissionManager.js';

export default {
  name: 'ekle',
  aliases: ['whitelistekle', 'wlekle', 'whitelist'],
  description: 'Whitelist listesine numara ekler, siler veya listeler (Sadece Bot Sahibi)',
  async execute(sock, msg, from, args = [], ctx = {}) {
    const sender = msg?.key?.participant || from;
    const senderNumber = sender.split('@')[0];
    const isOwner = isBotOwner(msg, senderNumber) || ctx?.isOwner;

    // Sadece bot sahibi kullanabilir
    if (!isOwner) {
      await sock.sendMessage(from, { text: '⛔ Bu komut yalnızca *Bot Sahibi* tarafından kullanılabilir.' });
      return;
    }

    if (!args || args.length === 0) {
      const list = getWhitelist();
      if (list.length === 0) {
        await sock.sendMessage(from, {
          text: '📋 *Whitelist (İzinli Numaralar)*\n━━━━━━━━━━━━━━━━━━━━\nŞu anda listede kayıtlı numara yok.\n\n➕ *Kullanım:* `!ekle +90535xxxxxxx`\n➖ *Çıkarma:* `!ekle cikar <numara>`'
        });
        return;
      }

      let text = `📋 *Whitelist (İzinli Numaralar - ${list.length})*\n━━━━━━━━━━━━━━━━━━━━\n`;
      list.forEach((item, index) => {
        text += `${index + 1}. +${item.phone} _(${new Date(item.addedAt).toLocaleDateString('tr-TR')})_\n`;
      });
      text += `━━━━━━━━━━━━━━━━━━━━\n➕ *Ekleme:* \`!ekle <numara>\`\n➖ *Çıkarma:* \`!ekle cikar <numara>\``;
      await sock.sendMessage(from, { text });
      return;
    }

    const sub = (args[0] || '').toLowerCase();
    if (sub === 'cikar' || sub === 'sil' || sub === 'kaldir' || sub === 'remove' || sub === 'del') {
      const targetPhone = args.slice(1).join('');
      if (!targetPhone) {
        await sock.sendMessage(from, { text: '⚠️ Lütfen çıkarılacak numarayı belirtin. Örn: `!ekle cikar 905351029544`' });
        return;
      }
      const res = removeFromWhitelist(targetPhone);
      if (res.success) {
        await sock.sendMessage(from, { text: `✅ *+${res.phone}* başarıyla whitelistten çıkarıldı.` });
      } else {
        await sock.sendMessage(from, { text: `⚠️ *+${normalizePhoneNumber(targetPhone)}* listede bulunamadı.` });
      }
      return;
    }

    if (sub === 'liste' || sub === 'list') {
      const list = getWhitelist();
      let text = `📋 *Whitelist (${list.length})*\n━━━━━━━━━━━━━━━━━━━━\n`;
      list.forEach((item, index) => {
        text += `${index + 1}. +${item.phone}\n`;
      });
      await sock.sendMessage(from, { text });
      return;
    }

    // Doğrudan numara ekleme: !ekle +90 535 102 95 44 veya !ekle 05351029544
    const phoneInput = args.join('');
    const res = addToWhitelist(phoneInput, senderNumber);
    if (!res.success) {
      await sock.sendMessage(from, { text: `❌ Geçersiz numara: ${res.message || 'Numara doğrulanamadı'}` });
      return;
    }

    await sock.sendMessage(from, {
      text: `✅ *+${res.phone}* başarıyla whitelist veritabanına eklendi!\nArtık indirme ve medya özelliklerini serbestçe kullanabilir.`
    });
  }
};
