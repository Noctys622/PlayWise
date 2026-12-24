const http = require('http');
const stnCoordination = require('./stn-coordination');
const lsBackup = require('./ls-backup');
const tempBackup = require('./temp-backup');
const uploadBackup = require('./upload-backup');
const atlas = require('./atlas-support');
const reviews = require('./reviews');
const illegalBackup = require('./illegal-backup');
const lsFeatures = require('./ls-features');
const { withTicketLock, fetchTranscriptMessages } = require('./ticket-core');
const {
  Client,
  Events,
  GatewayIntentBits,
  ActivityType,
  EmbedBuilder,
  SlashCommandBuilder,
  PermissionFlagsBits,
  Partials,
  ChannelType,
  PermissionsBitField,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  StringSelectMenuBuilder
} = require('discord.js');

const PORT = process.env.PORT || 3000;
const client = new Client({
  allowedMentions: { parse: [], repliedUser: false },
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent
  ],
  partials: [Partials.Channel],
  presence: {
    activities: [{ name: 'At your service', type: ActivityType.Playing }],
    status: 'online'
  }
});

const server = http.createServer((req, res) => {
  if (req.url?.startsWith('/stn/')) return void stnCoordination.route(client, req, res);
  const ready = client.isReady();
  const healthCheck = req.url?.split('?')[0] === '/healthz';
  res.writeHead(healthCheck && !ready ? 503 : 200, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify({
    ok: healthCheck ? ready : true,
    version: 'tickets-v3-backupls',
    discord: client.isReady() ? 'online' : 'offline',
    guilds: client.isReady() ? client.guilds.cache.size : 0
  }));
});
server.listen(PORT, '0.0.0.0', () => console.log('[WEB] Port', PORT));
server.on('error', error => {
  console.error('[WEB]', error.message);
  shutdown(1);
});


const TICKET_CATEGORY_NAME = '📩・tickets-mp';
const TICKET_LOG_CHANNEL_NAME = '📜・ticket-logs';

const TICKET_SUBJECTS = {
  assistance: { label: 'Assistance générale', emoji: '🆘' },
  site: { label: 'Problème avec le site', emoji: '🌐' },
  discord: { label: 'Problème Discord', emoji: '💬' },
  bot: { label: 'Problème avec le bot', emoji: '🤖' },
  partenariat: { label: 'Partenariat', emoji: '🤝' },
  signalement: { label: 'Signalement', emoji: '🚨' },
  suggestion: { label: 'Suggestion', emoji: '💡' },
  autre: { label: 'Autre question / problème', emoji: '❓' }
};

function ticketSubjectLabel(value) {
  const item = TICKET_SUBJECTS[value];
  return item ? item.emoji + ' ' + item.label : '❓ Non précisé';
}

function ticketTopic(userId, subject = 'autre', claimedBy = '') {
  return 'DM_TICKET:' + userId + '|SUBJECT:' + subject + (claimedBy ? '|CLAIM:' + claimedBy : '');
}

function parseTicketTopic(topic = '') {
  if (!topic.startsWith('DM_TICKET:')) return null;
  const parts = topic.split('|');
  const userId = parts[0].slice('DM_TICKET:'.length);
  const subject = (parts.find(p => p.startsWith('SUBJECT:')) || 'SUBJECT:autre').slice('SUBJECT:'.length);
  const claimedBy = (parts.find(p => p.startsWith('CLAIM:')) || 'CLAIM:').slice('CLAIM:'.length) || null;
  return { userId, subject, claimedBy };
}

async function getMainGuild() {
  const configured = process.env.DISCORD_GUILD_ID;
  if (configured) {
    const guild = client.guilds.cache.get(configured) || await client.guilds.fetch(configured).catch(() => null);
    if (guild) return guild;
  }
  return client.guilds.cache.size === 1 ? client.guilds.cache.first() : null;
}

function getStaffRole(guild) {
  const configured = process.env.TICKET_STAFF_ROLE_ID;
  if (configured && guild.roles.cache.has(configured)) return guild.roles.cache.get(configured);
  return guild.roles.cache
    .filter(r => r.id !== guild.roles.everyone.id)
    .sort((a, b) => b.position - a.position)
    .find(r => /staff|support|mod[eé]rateur|admin/i.test(r.name)) || null;
}

function isTicketStaff(member, guild) {
  if (!member || !guild) return false;
  const permissions = member.permissions;
  const role = getStaffRole(guild);
  return Boolean(permissions?.has(PermissionFlagsBits.ManageChannels) ||
    (role && member.roles?.cache?.has(role.id)));
}

function ticketOverwrites(guild) {
  const allow = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles,
    PermissionFlagsBits.EmbedLinks];
  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    { id: client.user.id, allow: [...allow, PermissionFlagsBits.ManageChannels] }
  ];
  const role = getStaffRole(guild);
  if (role) overwrites.push({ id: role.id, allow });
  return overwrites;
}

async function getOrCreateTicketCategory(guild) {
  return withTicketLock('category:' + guild.id, () => createTicketCategory(guild));
}

async function createTicketCategory(guild) {
  let category = guild.channels.cache.find(
    c => c.type === ChannelType.GuildCategory && c.name === TICKET_CATEGORY_NAME
  );

  if (!category) {
    const overwrites = ticketOverwrites(guild);

    category = await guild.channels.create({
      name: TICKET_CATEGORY_NAME,
      type: ChannelType.GuildCategory,
      permissionOverwrites: overwrites
    });
  }

  return category;
}

async function getOrCreateTicketLogChannel(guild) {
  return withTicketLock('logs:' + guild.id, () => createTicketLogChannel(guild));
}

async function createTicketLogChannel(guild) {
  const category = await getOrCreateTicketCategory(guild);
  let channel = guild.channels.cache.find(
    c => c.type === ChannelType.GuildText && c.name === TICKET_LOG_CHANNEL_NAME && c.parentId === category.id
  );

  if (!channel) {
    channel = await guild.channels.create({
      name: TICKET_LOG_CHANNEL_NAME,
      type: ChannelType.GuildText,
      parent: category.id,
      topic: 'Logs des tickets MP Route 68',
      permissionOverwrites: ticketOverwrites(guild)
    });
  }

  return channel;
}

async function findTicketChannel(guild, userId) {
  return guild.channels.cache.find(
    c => c.type === ChannelType.GuildText && c.topic?.startsWith('DM_TICKET:' + userId + '|')
  ) || null;
}

function safeChannelName(username, userId) {
  const slug = username.toLowerCase()
    .replace(/[^a-z0-9-_]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 20) || 'membre';
  return ('ticket-' + slug + '-' + userId.slice(-4)).slice(0, 90);
}

function buildTicketActions(claimedBy = null) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('claim_dm_ticket')
      .setLabel(claimedBy ? 'Pris en charge' : 'Prendre en charge')
      .setEmoji(claimedBy ? '✅' : '🙋')
      .setStyle(claimedBy ? ButtonStyle.Secondary : ButtonStyle.Success)
      .setDisabled(Boolean(claimedBy)),
    new ButtonBuilder()
      .setCustomId('ticket_user_info')
      .setLabel('Infos membre')
      .setEmoji('👤')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('close_dm_ticket')
      .setLabel('Fermer')
      .setEmoji('🔒')
      .setStyle(ButtonStyle.Danger)
  );
}

function buildTicketUserActions(channel) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('close_dm_ticket:' + channel.id)
      .setLabel('Fermer le ticket')
      .setEmoji('🔒')
      .setStyle(ButtonStyle.Danger)
  );
}

async function resolveCloseTicket(interaction, channelId) {
  if (!channelId) return interaction.channel;
  const guild = await getMainGuild();
  return guild?.channels.cache.get(channelId) ||
    await guild?.channels.fetch(channelId).catch(() => null) || null;
}

function canCloseTicket(interaction, channel, data) {
  return interaction.user.id === data.userId ||
    (interaction.guildId === channel.guild.id && isTicketStaff(interaction.member, channel.guild));
}

function showCloseTicketModal(interaction, channel) {
  const modal = new ModalBuilder()
    .setCustomId('close_dm_ticket_modal:' + channel.id)
    .setTitle('Fermer le ticket');
  const reason = new TextInputBuilder()
    .setCustomId('close_reason')
    .setLabel('Raison de la fermeture')
    .setPlaceholder('Ex. Demande résolue')
    .setRequired(true)
    .setMaxLength(300)
    .setStyle(TextInputStyle.Paragraph);
  modal.addComponents(new ActionRowBuilder().addComponents(reason));
  return interaction.showModal(modal);
}

function buildTicketStaffEmbed(user, subject = 'autre', claimedBy = null) {
  return new EmbedBuilder()
    .setColor(claimedBy ? 0x57F287 : 0xFEE75C)
    .setAuthor({ name: 'Route 68 • Support privé', iconURL: client.user.displayAvatarURL() })
    .setTitle('🎫 Ticket de ' + user.username)
    .setThumbnail(user.displayAvatarURL({ size: 256 }))
    .setDescription(
      'Un membre vient de contacter le support en message privé.\n\n' +
      '**Répondez directement dans ce salon** : chaque message sera transmis en MP au membre.'
    )
    .addFields(
      { name: '👤 Membre', value: '<@' + user.id + '>', inline: true },
      { name: '🆔 ID', value: '`' + user.id + '`', inline: true },
      { name: '📂 Sujet', value: ticketSubjectLabel(subject), inline: false },
      { name: '📌 Statut', value: claimedBy ? '🟢 Pris en charge' : '🟠 En attente d’un membre du staff', inline: true },
      { name: '🛡️ Responsable', value: claimedBy ? '<@' + claimedBy + '>' : 'Aucun', inline: true }
    )
    .setFooter({ text: 'Route 68 • Ticket MP' })
    .setTimestamp();
}

async function getOrCreateTicketChannel(guild, user, subject = 'autre') {
  let channel = await findTicketChannel(guild, user.id);
  if (channel) return channel;

  const category = await getOrCreateTicketCategory(guild);
  const overwrites = ticketOverwrites(guild);

  channel = await guild.channels.create({
    name: safeChannelName(user.username, user.id),
    type: ChannelType.GuildText,
    parent: category.id,
    topic: ticketTopic(user.id, subject),
    permissionOverwrites: overwrites
  });

  try {
    await channel.send({
      embeds: [buildTicketStaffEmbed(user, subject)],
      components: [buildTicketActions()]
    });
  } catch (error) {
    await channel.delete('Création de ticket incomplète').catch(() => {});
    throw error;
  }

  return channel;
}

async function relayDmToTicket(message) {
  const guild = await getMainGuild();
  if (!guild) {
    return message.reply("❌ Aucun serveur n'est configuré pour recevoir les tickets.");
  }

  const member = await guild.members.fetch(message.author.id).catch(() => null);
  if (!member) return message.reply('❌ Rejoins le serveur Route 68 pour contacter son support.');

  const existing = await findTicketChannel(guild, message.author.id);
  const channel = await getOrCreateTicketChannel(guild, message.author, 'autre');

  if (!existing) {
    await message.author.send({
      embeds: [
        new EmbedBuilder()
          .setColor(0x5865F2)
          .setAuthor({ name: 'Route 68 • Support', iconURL: client.user.displayAvatarURL() })
          .setTitle('🎫 Ticket ouvert')
          .setDescription(
            'Bonjour **' + message.author.username + '** 👋\n\n' +
            'Ton ticket vient d’être créé. Tu peux continuer à écrire **ici en MP**.\n' +
            'Tes messages sont transmis directement à notre équipe support.\n\n' +
            '🟠 **Statut :** En attente d’un membre du staff'
          )
          .setFooter({ text: 'Route 68 • Un seul ticket ouvert par personne' })
          .setTimestamp()
      ],
      components: [buildTicketUserActions(channel)]
    }).catch(() => {});
  }

  const embed = new EmbedBuilder()
    .setColor(0x5865F2)
    .setAuthor({
      name: message.author.username + ' • Membre',
      iconURL: message.author.displayAvatarURL()
    })
    .setDescription(message.content || '*Pièce jointe envoyée*')
    .setFooter({ text: 'Message reçu en MP' })
    .setTimestamp();

  const files = [...message.attachments.values()].map(a => a.url);
  await channel.send({ embeds: [embed], files });
  await message.react('✅').catch(() => {});
}

async function relayStaffToUser(message, userId) {
  if (message.author.bot) return;
  const user = await client.users.fetch(userId).catch(() => null);
  if (!user) return;

  const member = message.member || await message.guild?.members.fetch(message.author.id).catch(() => null);
  const highestRole = member?.roles?.highest && member.roles.highest.id !== message.guild?.roles.everyone.id
    ? member.roles.highest.name
    : 'Staff';

  const staffName = member?.displayName || message.author.username;

  const embed = new EmbedBuilder()
    .setColor(0x57F287)
    .setAuthor({
      name: staffName + ' • ' + highestRole,
      iconURL: message.author.displayAvatarURL()
    })
    .setDescription(message.content || '*Pièce jointe envoyée*')
    .setFooter({ text: 'Route 68 • Support MP' })
    .setTimestamp();

  const files = [...message.attachments.values()].map(a => a.url);
  try {
    await user.send({ embeds: [embed], files, components: [buildTicketUserActions(message.channel)] });
    await message.react('✅').catch(() => {});
  } catch {
    await message.reply("❌ Message non transmis : ce membre a fermé ses MP ou le fichier est trop volumineux.").catch(() => {});
  }
}

async function buildTranscript(channel) {
  const fetched = await fetchTranscriptMessages(channel);

  const lines = fetched.sort((a, b) => a.createdTimestamp - b.createdTimestamp).map(msg => {
    const date = new Date(msg.createdTimestamp).toLocaleString('fr-BE', { timeZone: 'Europe/Brussels' });
    const text = msg.content || '';
    const embedText = msg.embeds.map(e => [e.author?.name, e.title, e.description,
      ...(e.fields || []).map(f => f.name + ': ' + f.value)].filter(Boolean).join(' — ')).filter(Boolean).join(' | ');
    const attachments = [...msg.attachments.values()].map(a => a.url).join(' ');
    return '[' + date + '] ' + (msg.author?.tag || msg.author?.username || 'Inconnu') + ': ' +
      [text, embedText, attachments].filter(Boolean).join(' ');
  });

  return Buffer.from(lines.join('\n') || 'Aucun message.', 'utf8');
}

async function logClosedTicket(channel, data, closer, reason) {
  const logChannel = await getOrCreateTicketLogChannel(channel.guild);

  const transcript = await buildTranscript(channel);
  const user = await client.users.fetch(data.userId).catch(() => null);

  const embed = new EmbedBuilder()
    .setColor(0xED4245)
    .setTitle('📁 Ticket fermé')
    .addFields(
      { name: '👤 Membre', value: user ? user.username + ' (`' + data.userId + '`)' : '`' + data.userId + '`', inline: false },
      { name: '📂 Sujet', value: ticketSubjectLabel(data.subject), inline: true },
      { name: '🛡️ Pris en charge par', value: data.claimedBy ? '<@' + data.claimedBy + '>' : 'Personne', inline: true },
      { name: '🔒 Fermé par', value: '<@' + closer.id + '>', inline: true },
      { name: '📝 Raison', value: reason.slice(0, 1024), inline: false }
    )
    .setFooter({ text: 'Route 68 • Historique ticket' })
    .setTimestamp();

  await logChannel.send({
    embeds: [embed],
    files: [{ attachment: transcript, name: 'transcript-' + channel.id + '.txt' }]
  });
}

async function openTicket(interaction, subject, description = '') {
  const guild = interaction.guild;
  if (!guild) return interaction.editReply({ content: '❌ Ouvre ton ticket depuis le serveur.' });
  const existing = await findTicketChannel(guild, interaction.user.id);
  if (existing) {
    await interaction.user.send({ content: '🎫 Ton ticket est déjà ouvert. Continue la conversation ici.',
      components: [buildTicketUserActions(existing)] });
    return interaction.editReply({ content: '🎫 Tu as déjà un ticket ouvert. Retrouve-le dans tes MP.' });
  }
  // Check DMs before creating the staff channel to avoid orphan tickets.
  let dm;
  try {
    dm = await interaction.user.send({ embeds: [new EmbedBuilder().setColor(0x5865F2)
      .setTitle('📩 Ouverture de ton ticket')
      .setDescription('Nous préparons ta conversation avec le support Route 68.')] });
  } catch {
    return interaction.editReply({ content: '⚠️ Active les messages privés pour ce serveur, puis réessaie.' });
  }
  const channel = await getOrCreateTicketChannel(guild, interaction.user, subject);
  try {
    if (description) await channel.send({ embeds: [new EmbedBuilder().setColor(0x5865F2)
      .setAuthor({ name: interaction.user.username + ' • Demande initiale', iconURL: interaction.user.displayAvatarURL() })
      .setDescription(description).setTimestamp()] });
    await dm.edit({ embeds: [new EmbedBuilder().setColor(0x5865F2)
      .setAuthor({ name: 'Route 68 • Support privé', iconURL: client.user.displayAvatarURL() })
      .setTitle('🎫 Ton ticket est ouvert')
      .setDescription('**Catégorie :** ' + ticketSubjectLabel(subject) +
        '\n**Statut :** En attente du staff.\n\nTa demande a été transmise. Continue à écrire ici : texte, captures et fichiers sont envoyés au support.')
      .setFooter({ text: 'Route 68 • Tu peux fermer le ticket avec le bouton ci-dessous' }).setTimestamp()],
      components: [buildTicketUserActions(channel)] });
  } catch (error) {
    await channel.delete('Ouverture incomplète').catch(() => {});
    throw error;
  }
  return interaction.editReply({ content: '✅ Ticket ouvert ! Clique ci-dessous pour continuer en MP.',
    components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link)
      .setLabel('Ouvrir la conversation').setURL('https://discord.com/channels/@me/' + dm.channelId))] });
}

function buildTicketPanel() {
      const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setAuthor({ name: 'Route 68 • Support', iconURL: client.user.displayAvatarURL() })
        .setTitle('Besoin d’aide ?')
        .setDescription(
          'Notre équipe est là pour t’aider.\n\n' +
          '**1.** Ouvre un ticket avec le bouton ci-dessous.\n' +
          '**2.** Choisis une catégorie et décris ta demande.\n' +
          '**3.** Continue la conversation en **message privé** avec le bot.\n\n' +
          'Tu peux joindre des captures et fermer ton ticket une fois le problème résolu.'
        )
        .setFooter({ text: 'Route 68 • Support' });

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('open_ticket_categories')
          .setLabel('Créer un ticket')
          .setEmoji('🎫')
          .setStyle(ButtonStyle.Primary)
      );

      return { embeds: [embed], components: [row] };
}

const commands = [
  new SlashCommandBuilder().setName('connexion').setDescription('Génère un code privé pour se connecter à Coordination STN'),
  new SlashCommandBuilder().setName('legal').setDescription('Publie ou actualise les entreprises à reprendre de STN'),
  new SlashCommandBuilder().setName('illegal').setDescription('Publie ou actualise les groupes illégaux de STN'),
  reviews.command,
  lsBackup.command,
  tempBackup.command,
  uploadBackup.command,
  illegalBackup.command,
  ...lsFeatures.commands,
  ...atlas.commands,
  new SlashCommandBuilder().setName('setpdp').setDescription('Change la photo du bot sur ce serveur').setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addAttachmentOption(o => o.setName('image').setDescription('PNG, JPG ou WEBP (2 Mo max)').setRequired(true)),
  new SlashCommandBuilder().setName('resetpdp').setDescription('Restaure la photo globale du bot').setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('setbanner').setDescription('Change la bannière globale du profil du bot').setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addAttachmentOption(o => o.setName('image').setDescription('PNG, JPG ou WEBP (2 Mo max)').setRequired(true)),
  new SlashCommandBuilder().setName('resetbanner').setDescription('Supprime la bannière globale du bot').setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('ping').setDescription('Affiche la latence du bot'),
  new SlashCommandBuilder().setName('help').setDescription('Affiche les commandes'),
  new SlashCommandBuilder().setName('serverinfo').setDescription('Informations sur le serveur'),
  new SlashCommandBuilder()
    .setName('userinfo')
    .setDescription('Informations sur un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(false)),
  new SlashCommandBuilder()
    .setName('avatar')
    .setDescription("Affiche l'avatar d'un membre")
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(false)),
  new SlashCommandBuilder()
    .setName('say')
    .setDescription('Fait envoyer un message par le bot')
    .addStringOption(o => o.setName('message').setDescription('Message').setRequired(true)),
  new SlashCommandBuilder()
    .setName('embed')
    .setDescription('Envoie un embed personnalisé dans le salon choisi')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addStringOption(o => o.setName('titre').setDescription("Titre de l'embed").setMaxLength(256).setRequired(true))
    .addStringOption(o => o.setName('description').setDescription("Description de l'embed").setMaxLength(4000).setRequired(true))
    .addChannelOption(o => o.setName('salon').setDescription("Salon où envoyer l'embed").addChannelTypes(ChannelType.GuildText).setRequired(true))
    .addAttachmentOption(o => o.setName('image').setDescription('Image facultative (PNG, JPG, WEBP ou GIF)').setRequired(false)),
  new SlashCommandBuilder()
    .setName('clear')
    .setDescription('Supprime des messages')
    .addIntegerOption(o => o.setName('nombre').setDescription('1 à 100').setMinValue(1).setMaxValue(100).setRequired(true)),
  new SlashCommandBuilder()
    .setName('poll')
    .setDescription('Crée un sondage oui/non')
    .addStringOption(o => o.setName('question').setDescription('Question').setRequired(true)),
  new SlashCommandBuilder().setName('status').setDescription('Affiche le statut du bot'),
  new SlashCommandBuilder().setName('close').setDescription('Ferme un ticket MP'),
  new SlashCommandBuilder().setName('ticketpanel').setDescription('Envoie le panneau de création de ticket'),
  new SlashCommandBuilder()
    .setName('kick').setDescription('Expulse un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre à expulser').setRequired(true))
    .addStringOption(o => o.setName('raison').setDescription('Raison').setRequired(false)),
  new SlashCommandBuilder()
    .setName('ban').setDescription('Bannit un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre à bannir').setRequired(true))
    .addStringOption(o => o.setName('raison').setDescription('Raison').setRequired(false)),
  new SlashCommandBuilder()
    .setName('timeout').setDescription('Met un membre en timeout')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true))
    .addIntegerOption(o => o.setName('minutes').setDescription('Durée en minutes').setMinValue(1).setMaxValue(10080).setRequired(true))
    .addStringOption(o => o.setName('raison').setDescription('Raison').setRequired(false)),
  new SlashCommandBuilder()
    .setName('untimeout').setDescription('Retire le timeout d’un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true)),
  new SlashCommandBuilder()
    .setName('slowmode').setDescription('Modifie le mode lent du salon')
    .addIntegerOption(o => o.setName('secondes').setDescription('0 à 21600 secondes').setMinValue(0).setMaxValue(21600).setRequired(true)),
  new SlashCommandBuilder().setName('lock').setDescription('Verrouille le salon actuel'),
  new SlashCommandBuilder().setName('unlock').setDescription('Déverrouille le salon actuel'),
  new SlashCommandBuilder()
    .setName('nick').setDescription('Change le surnom d’un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true))
    .addStringOption(o => o.setName('surnom').setDescription('Nouveau surnom').setRequired(true).setMaxLength(32)),
  new SlashCommandBuilder()
    .setName('role').setDescription('Ajoute ou retire un rôle')
    .addStringOption(o => o.setName('action').setDescription('Action').setRequired(true).addChoices(
      { name: 'Ajouter', value: 'add' },
      { name: 'Retirer', value: 'remove' }
    ))
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true))
    .addRoleOption(o => o.setName('role').setDescription('Rôle').setRequired(true)),
  new SlashCommandBuilder()
    .setName('announce').setDescription('Envoie une annonce')
    .addStringOption(o => o.setName('titre').setDescription('Titre').setRequired(true))
    .addStringOption(o => o.setName('message').setDescription('Message').setRequired(true)),
  new SlashCommandBuilder().setName('membercount').setDescription('Affiche le nombre de membres'),
  new SlashCommandBuilder().setName('ticketinfo').setDescription('Affiche les infos du ticket actuel')
].map(c => typeof c.toJSON === 'function' ? c.setDMPermission(false).toJSON() : c);

async function refreshTicketPanels(guild) {
  for (const channel of guild.channels.cache.values()) {
    if (channel.type !== ChannelType.GuildText || !channel.viewable ||
        !channel.permissionsFor(guild.members.me)?.has(PermissionFlagsBits.ReadMessageHistory)) continue;
    try {
      const messages = await channel.messages.fetch({ limit: 100 });
      for (const message of messages.values()) {
        if (message.author.id !== client.user.id) continue;
        if (message.components.some(row => row.components.some(button =>
          button.customId === 'open_ticket_categories' || button.customId === 'open_dm_ticket'))) {
          await message.edit(buildTicketPanel());
          console.log('[TICKETS] Panneau actualisé dans', channel.name);
        }
      }
    } catch (error) {
      console.warn('[TICKETS] Panneau non actualisé dans', channel.name, ':', error.message);
    }
  }
}

lsFeatures.attach(client);
atlas.attach(client);
client.once(Events.ClientReady, async () => {
  console.log('[DISCORD] Connecté en tant que', client.user.tag);
  void stnCoordination.checkStorage(client);
  client.user.setPresence({
    activities: [{ name: 'At your service', type: ActivityType.Playing }],
    status: 'online'
  });

  for (const guild of client.guilds.cache.values()) {
    try {
      await guild.commands.set(commands);
      console.log('[COMMANDS] Enregistrées sur', guild.name);
      await refreshTicketPanels(guild);
    } catch (e) {
      console.error('[COMMANDS]', e.message);
    }
  }
});

client.on('guildCreate', async guild => {
  try { await guild.commands.set(commands); } catch (e) { console.error(e.message); }
});

async function handleInteraction(interaction) {
  try {
    if (await stnCoordination.handle(client, interaction)) return;
    if ((interaction.isChatInputCommand() && ['ticket', 'autorole'].includes(interaction.commandName)) ||
        (interaction.isButton() && ['atlas_ticket_open', 'atlas_ticket_close'].includes(interaction.customId)) ||
        (interaction.isStringSelectMenu() && interaction.customId === 'atlas_ticket_service')) {
      await atlas.handle(interaction);
      return;
    }
    if (await tempBackup.handle(interaction)) return;
    if (await uploadBackup.handle(interaction)) return;
    if (await reviews.handle(interaction)) return;
    if (await illegalBackup.handle(interaction)) return;
    if (interaction.isChatInputCommand() && ['setpdp', 'resetpdp'].includes(interaction.commandName)) {
      if (!interaction.inGuild() || !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator))
        return interaction.reply({ content: '❌ Réservé aux administrateurs.', ephemeral: true });
      await interaction.deferReply({ ephemeral: true });
      try {
        let avatar = null;
        if (interaction.commandName === 'setpdp') {
          const file = interaction.options.getAttachment('image');
          if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.contentType) || file.size > 2 * 1024 * 1024)
            return interaction.editReply('❌ Image PNG, JPG ou WEBP de moins de 2 Mo requise.');
          const response = await fetch(file.url);
          if (!response.ok) throw new Error('Téléchargement impossible');
          const bytes = Buffer.from(await response.arrayBuffer());
          if (bytes.length > 2 * 1024 * 1024) throw new Error('Image trop grande');
          avatar = 'data:' + file.contentType + ';base64,' + bytes.toString('base64');
        }
        await client.rest.patch('/guilds/' + interaction.guildId + '/members/@me', { body: { avatar } });
        return interaction.editReply(avatar ? '✅ Photo du bot modifiée sur ce serveur.' : '✅ Photo du serveur réinitialisée.');
      } catch (error) {
        console.error('[AVATAR]', error);
        return interaction.editReply('❌ Discord a refusé la modification. Vérifie que cette fonctionnalité est disponible pour ton bot.');
      }
    }
    if (interaction.isChatInputCommand() && ['setbanner', 'resetbanner'].includes(interaction.commandName)) {
      if (!interaction.inGuild() || !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator))
        return interaction.reply({ content: '❌ Réservé aux administrateurs.', ephemeral: true });
      await interaction.deferReply({ ephemeral: true });
      try {
        let banner = null;
        if (interaction.commandName === 'setbanner') {
          const file = interaction.options.getAttachment('image', true);
          if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.contentType) || file.size > 2 * 1024 * 1024)
            return interaction.editReply('❌ Utilise une image PNG, JPG ou WEBP de moins de 2 Mo.');
          const response = await fetch(file.url);
          if (!response.ok) throw new Error('Image inaccessible');
          const bytes = Buffer.from(await response.arrayBuffer());
          if (bytes.length > 2 * 1024 * 1024) return interaction.editReply('❌ Image trop volumineuse.');
          banner = 'data:' + file.contentType + ';base64,' + bytes.toString('base64');
        }
        await client.rest.patch('/users/@me', { body: { banner } });
        return interaction.editReply(banner ? '✅ Bannière globale du bot modifiée. Elle sera visible sur tous les serveurs.' : '✅ Bannière globale du bot supprimée.');
      } catch (error) {
        console.error('[BANNER]', error);
        return interaction.editReply('❌ Discord a refusé la modification de la bannière. Cette fonctionnalité peut être indisponible pour les bots.');
      }
    }
    if (await lsFeatures.handle(interaction)) return;
    if (await lsBackup.handle(interaction)) return;
    if (interaction.isButton() && interaction.customId === 'claim_dm_ticket') {
      const data = parseTicketTopic(interaction.channel?.topic || '');
      if (!data) {
        return interaction.editReply({ content: '❌ Ce bouton fonctionne uniquement dans un ticket.', ephemeral: true });
      }
      if (!isTicketStaff(interaction.member, interaction.guild)) {
        return interaction.editReply({ content: '❌ Seul le staff peut prendre en charge ce ticket.' });
      }
      if (data.claimedBy) {
        return interaction.editReply({ content: '❌ Ce ticket est déjà pris en charge par <@' + data.claimedBy + '>.' });
      }

      const user = await client.users.fetch(data.userId).catch(() => null);
      await interaction.channel.setTopic(ticketTopic(data.userId, data.subject, interaction.user.id));

      if (user) {
        await interaction.message.edit({
          embeds: [buildTicketStaffEmbed(user, data.subject, interaction.user.id)],
          components: [buildTicketActions(interaction.user.id)]
        });
      }
      await interaction.editReply({ content: '✅ Tu prends en charge ce ticket.' });

      await interaction.channel.send({
        embeds: [
          new EmbedBuilder()
            .setColor(0x57F287)
            .setDescription('✅ <@' + interaction.user.id + '> a pris en charge ce ticket.')
            .setTimestamp()
        ]
      });

      if (user) {
        await user.send({
          embeds: [
            new EmbedBuilder()
              .setColor(0x57F287)
              .setTitle('✅ Ton ticket est pris en charge')
              .setDescription(
                '**' + interaction.user.username + '** s’occupe maintenant de ta demande.\n\n' +
                'Tu peux continuer à écrire directement ici.'
              )
              .setFooter({ text: 'Route 68 • Support MP' })
              .setTimestamp()
          ]
        }).catch(() => {});
      }
      return;
    }

    if (interaction.isButton() && interaction.customId === 'ticket_user_info') {
      const data = parseTicketTopic(interaction.channel?.topic || '');
      if (!data) {
        return interaction.reply({ content: '❌ Ce bouton fonctionne uniquement dans un ticket.', ephemeral: true });
      }

      const user = await client.users.fetch(data.userId).catch(() => null);
      if (!user) return interaction.reply({ content: '❌ Utilisateur introuvable.', ephemeral: true });

      return interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setColor(0x5865F2)
            .setTitle('👤 Informations du membre')
            .setThumbnail(user.displayAvatarURL({ size: 256 }))
            .addFields(
              { name: 'Pseudo', value: user.tag || user.username, inline: true },
              { name: 'ID', value: '`' + user.id + '`', inline: true },
              { name: 'Sujet', value: ticketSubjectLabel(data.subject), inline: false },
              { name: 'Compte créé', value: '<t:' + Math.floor(user.createdTimestamp / 1000) + ':F>', inline: false }
            )
        ],
        ephemeral: true
      });
    }

    if (interaction.isButton() && (interaction.customId === 'close_dm_ticket' || interaction.customId.startsWith('close_dm_ticket:'))) {
      const channel = await resolveCloseTicket(interaction, interaction.customId.split(':')[1]);
      const data = parseTicketTopic(channel?.topic || '');
      if (!data) {
        return interaction.reply({ content: '❌ Ce ticket est déjà fermé ou introuvable.', ephemeral: true });
      }
      if (!canCloseTicket(interaction, channel, data)) {
        return interaction.reply({ content: '❌ Seuls l’auteur du ticket et le staff peuvent le fermer.', ephemeral: true });
      }
      return showCloseTicketModal(interaction, channel);
    }

    if (interaction.isModalSubmit() && (interaction.customId === 'close_dm_ticket_modal' || interaction.customId.startsWith('close_dm_ticket_modal:'))) {
      const channel = await resolveCloseTicket(interaction, interaction.customId.split(':')[1]);
      const data = parseTicketTopic(channel?.topic || '');
      if (!data) {
        return interaction.editReply({ content: '❌ Ce formulaire ne correspond pas à un ticket.', ephemeral: true });
      }

      if (!canCloseTicket(interaction, channel, data)) {
        return interaction.editReply({ content: '❌ Seuls l’auteur du ticket et le staff peuvent le fermer.', ephemeral: true });
      }
      const reason = interaction.fields.getTextInputValue('close_reason').trim();
      if (!reason || reason.length > 300) {
        return interaction.editReply({ content: '❌ Indique une raison de fermeture (1 à 300 caractères).', ephemeral: true });
      }
      await logClosedTicket(channel, data, interaction.user, reason);
      const user = await client.users.fetch(data.userId).catch(() => null);
      await channel.delete('Ticket Support MP fermé : ' + reason);
      await interaction.editReply({ content: '🔒 Ticket fermé. La conversation a été archivée dans les logs.' });

      if (user) {
        await user.send({
          embeds: [
            new EmbedBuilder()
              .setColor(0xED4245)
              .setTitle('🔒 Ton ticket est fermé')
              .setDescription(
                'Ton ticket Route 68 vient d’être fermé par **' + interaction.user.username + '**.\n\n' +
                '**Raison :** ' + reason + '\n\n' +
                'Si tu as encore besoin d’aide, tu pourras ouvrir un nouveau ticket depuis le panneau support.'
              )
              .setFooter({ text: 'Route 68 • Support MP' })
              .setTimestamp()
          ]
        }).catch(() => {});
      }

      return;
    }

    if (interaction.isButton() && interaction.customId === 'open_ticket_categories') {
      const menu = new StringSelectMenuBuilder()
        .setCustomId('ticket_subject_menu')
        .setPlaceholder('Choisir une catégorie')
        .addOptions(
          { label: 'Assistance générale', value: 'assistance', emoji: '🆘', description: 'Besoin d’aide ou d’informations' },
          { label: 'Problème avec le site', value: 'site', emoji: '🌐', description: 'Bug ou problème sur Route 68' },
          { label: 'Problème Discord', value: 'discord', emoji: '💬', description: 'Serveur, rôle ou accès Discord' },
          { label: 'Problème avec le bot', value: 'bot', emoji: '🤖', description: 'Commande ou fonctionnalité du bot' },
          { label: 'Partenariat', value: 'partenariat', emoji: '🤝', description: 'Demande de partenariat' },
          { label: 'Signalement', value: 'signalement', emoji: '🚨', description: 'Signaler un problème ou un membre' },
          { label: 'Suggestion', value: 'suggestion', emoji: '💡', description: 'Proposer une idée à Route 68' },
          { label: 'Autre question / problème', value: 'autre', emoji: '❓', description: 'Toute autre demande' }
        );

      return interaction.reply({
        content: 'Choisis la catégorie de ton ticket :',
        components: [new ActionRowBuilder().addComponents(menu)],
        ephemeral: true
      });
    }

    if (interaction.isStringSelectMenu() && interaction.customId === 'ticket_subject_menu') {
      const subject = interaction.values[0];
      if (!interaction.guild || !Object.hasOwn(TICKET_SUBJECTS, subject)) {
        return interaction.reply({ content: '❌ Catégorie invalide.', ephemeral: true });
      }
      const modal = new ModalBuilder().setCustomId('open_ticket_modal:' + subject)
        .setTitle('Décrire ta demande');
      const description = new TextInputBuilder().setCustomId('description')
        .setLabel('Comment pouvons-nous t’aider ?')
        .setPlaceholder('Explique le problème et ce que tu as déjà essayé.')
        .setStyle(TextInputStyle.Paragraph).setMinLength(10).setMaxLength(2000).setRequired(true);
      modal.addComponents(new ActionRowBuilder().addComponents(description));
      return interaction.showModal(modal);
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('open_ticket_modal:')) {
      const subject = interaction.customId.split(':')[1];
      const description = interaction.fields.getTextInputValue('description').trim();
      if (!Object.hasOwn(TICKET_SUBJECTS, subject) || description.length < 10 || description.length > 2000) {
        return interaction.editReply({ content: '❌ Décris ta demande en 10 à 2000 caractères.' });
      }
      return openTicket(interaction, subject, description);
    }

    // Old panels continue to work after the update.
    if (interaction.isButton() && interaction.customId === 'open_dm_ticket') {
      return openTicket(interaction, 'autre');
    }

    if (!interaction.isChatInputCommand()) return;
    if (interaction.commandName === 'ping') {
      return interaction.reply('🏓 Pong ! **' + client.ws.ping + ' ms**');
    }

    if (interaction.commandName === 'help') {
      const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('🤖 Route 68 — Commandes')
        .setDescription([
          '/ping — latence',
          '/serverinfo — infos serveur',
          '/userinfo — infos membre',
          '/avatar — avatar',
          '/poll — sondage',
          '/status — état du bot',
          '/say — message du bot (staff)',
          '/embed — embed (staff)',
          '/clear — supprimer des messages (staff)',
          '/close — fermer un ticket MP (staff)',
          '/ticketpanel — envoyer le panneau de tickets MP (staff)',
          '/ticket — panneau de tickets Atlas Studio (staff)',
          '/autorole — rôle automatique des nouveaux membres',
          '/ticketinfo — infos du ticket actuel',
          '/backupls — installer Route 68 (propriétaire)',
          '/backuptemp — créer les salons de stockage GTA RP (admin)',
          '/setpdp • /resetpdp — avatar par serveur (admin)',
          '/setautorole • /setwelcome • /setlog — configuration LS',
          '/lsconfig • /lsreset — paramètres LS',
          '/recrutement • /lsannonce • /lsstaff — garage LS',
          '/kick • /ban — modération',
          '/timeout • /untimeout — timeout',
          '/slowmode — mode lent',
          '/lock • /unlock — verrouiller un salon',
          '/nick — changer un surnom',
          '/role — ajouter/retirer un rôle',
          '/announce — annonce en embed',
          '/membercount — nombre de membres',
          '',
          '📩 **Tickets par MP**',
          'Un membre envoie un MP au bot → un salon privé est créé.',
          'Le staff répond dans le salon → le membre reçoit la réponse en MP.'
        ].join('\n'))
        .setTimestamp();
      return interaction.reply({ embeds: [embed], ephemeral: true });
    }

    if (interaction.commandName === 'serverinfo') {
      const g = interaction.guild;
      const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('📊 ' + g.name)
        .setThumbnail(g.iconURL({ size: 256 }))
        .addFields(
          { name: 'Membres', value: String(g.memberCount), inline: true },
          { name: 'ID', value: g.id, inline: true },
          { name: 'Créé', value: '<t:' + Math.floor(g.createdTimestamp / 1000) + ':D>', inline: true }
        );
      return interaction.reply({ embeds: [embed] });
    }

    if (interaction.commandName === 'userinfo') {
      const user = interaction.options.getUser('membre') || interaction.user;
      const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('👤 ' + user.username)
        .setThumbnail(user.displayAvatarURL({ size: 256 }))
        .addFields(
          { name: 'ID', value: user.id, inline: true },
          { name: 'Compte créé', value: '<t:' + Math.floor(user.createdTimestamp / 1000) + ':D>', inline: true }
        );
      return interaction.reply({ embeds: [embed] });
    }

    if (interaction.commandName === 'avatar') {
      const user = interaction.options.getUser('membre') || interaction.user;
      const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('Avatar de ' + user.username)
        .setImage(user.displayAvatarURL({ size: 1024 }));
      return interaction.reply({ embeds: [embed] });
    }

    if (interaction.commandName === 'say') {
      if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageMessages)) {
        return interaction.reply({ content: '❌ Permission Gérer les messages requise.', ephemeral: true });
      }
      const message = interaction.options.getString('message', true);
      await interaction.reply({ content: '✅ Envoyé.', ephemeral: true });
      return interaction.channel.send(message);
    }

    if (interaction.commandName === 'embed') {
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) {
        return interaction.reply({ content: '❌ Permission Gérer les messages requise.', ephemeral: true });
      }
      const salon = interaction.options.getChannel('salon', true);
      const image = interaction.options.getAttachment('image');
      const permissions = salon.permissionsFor(interaction.guild.members.me || interaction.client.user);
      if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
        return interaction.reply({ content: "❌ Le bot ne peut pas envoyer d'embed dans ce salon. Vérifie ses permissions.", ephemeral: true });
      }
      if (image && (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.contentType) || image.size > 8 * 1024 * 1024)) {
        return interaction.reply({ content: '❌ Image PNG, JPG, WEBP ou GIF de 8 Mo maximum requise.', ephemeral: true });
      }
      const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle(interaction.options.getString('titre', true))
        .setDescription(interaction.options.getString('description', true))
        .setFooter({ text: 'Envoyé par ' + interaction.user.username })
        .setTimestamp();
      if (image) embed.setImage(image.url);
      await interaction.deferReply({ ephemeral: true });
      await salon.send({ embeds: [embed], allowedMentions: { parse: [] } });
      return interaction.editReply({ content: '✅ Embed envoyé dans ' + salon.toString() + '.' });
    }

    if (interaction.commandName === 'clear') {
      if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageMessages)) {
        return interaction.reply({ content: '❌ Permission Gérer les messages requise.', ephemeral: true });
      }
      const amount = interaction.options.getInteger('nombre', true);
      const deleted = await interaction.channel.bulkDelete(amount, true);
      return interaction.reply({ content: '🧹 ' + deleted.size + ' message(s) supprimé(s).', ephemeral: true });
    }

    if (interaction.commandName === 'poll') {
      const question = interaction.options.getString('question', true);
      const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('📊 Sondage')
        .setDescription(question)
        .setFooter({ text: 'Créé par ' + interaction.user.username })
        .setTimestamp();
      const msg = await interaction.reply({ embeds: [embed], fetchReply: true });
      await msg.react('✅');
      await msg.react('❌');
      return;
    }

    if (interaction.commandName === 'status') {
      return interaction.reply({
        content: '🟢 Route 68 est en ligne\nServeurs : **' + client.guilds.cache.size + '**\nPing : **' + client.ws.ping + ' ms**',
        ephemeral: true
      });
    }


    if (interaction.commandName === 'kick') {
      if (!interaction.memberPermissions.has(PermissionFlagsBits.KickMembers)) {
        return interaction.reply({ content: '❌ Permission Expulser des membres requise.', ephemeral: true });
      }
      const user = interaction.options.getUser('membre', true);
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      const reason = interaction.options.getString('raison') || 'Aucune raison';
      if (!member || !member.kickable) return interaction.reply({ content: '❌ Je ne peux pas expulser ce membre.', ephemeral: true });
      await member.kick(reason);
      return interaction.reply('👢 **' + user.tag + '** a été expulsé. Raison : **' + reason + '**');
    }

    if (interaction.commandName === 'ban') {
      if (!interaction.memberPermissions.has(PermissionFlagsBits.BanMembers)) {
        return interaction.reply({ content: '❌ Permission Bannir des membres requise.', ephemeral: true });
      }
      const user = interaction.options.getUser('membre', true);
      const reason = interaction.options.getString('raison') || 'Aucune raison';
      await interaction.guild.members.ban(user.id, { reason });
      return interaction.reply('🔨 **' + user.tag + '** a été banni. Raison : **' + reason + '**');
    }

    if (interaction.commandName === 'timeout') {
      if (!interaction.memberPermissions.has(PermissionFlagsBits.ModerateMembers)) {
        return interaction.reply({ content: '❌ Permission Modérer les membres requise.', ephemeral: true });
      }
      const user = interaction.options.getUser('membre', true);
      const minutes = interaction.options.getInteger('minutes', true);
      const reason = interaction.options.getString('raison') || 'Aucune raison';
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member || !member.moderatable) return interaction.reply({ content: '❌ Je ne peux pas mettre ce membre en timeout.', ephemeral: true });
      await member.timeout(minutes * 60000, reason);
      return interaction.reply('⏳ **' + user.tag + '** est en timeout pendant **' + minutes + ' min**.');
    }

    if (interaction.commandName === 'untimeout') {
      if (!interaction.memberPermissions.has(PermissionFlagsBits.ModerateMembers)) {
        return interaction.reply({ content: '❌ Permission Modérer les membres requise.', ephemeral: true });
      }
      const user = interaction.options.getUser('membre', true);
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member || !member.moderatable) return interaction.reply({ content: '❌ Je ne peux pas modifier ce membre.', ephemeral: true });
      await member.timeout(null);
      return interaction.reply('✅ Timeout retiré pour **' + user.tag + '**.');
    }

    if (interaction.commandName === 'slowmode') {
      if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageChannels)) {
        return interaction.reply({ content: '❌ Permission Gérer les salons requise.', ephemeral: true });
      }
      const seconds = interaction.options.getInteger('secondes', true);
      if (!interaction.channel.setRateLimitPerUser) return interaction.reply({ content: '❌ Non disponible dans ce salon.', ephemeral: true });
      await interaction.channel.setRateLimitPerUser(seconds);
      return interaction.reply('⏱️ Mode lent réglé sur **' + seconds + ' seconde(s)**.');
    }

    if (interaction.commandName === 'lock' || interaction.commandName === 'unlock') {
      if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageChannels)) {
        return interaction.reply({ content: '❌ Permission Gérer les salons requise.', ephemeral: true });
      }
      const locked = interaction.commandName === 'lock';
      await interaction.channel.permissionOverwrites.edit(interaction.guild.roles.everyone, {
        SendMessages: locked ? false : null
      });
      return interaction.reply(locked ? '🔒 Salon verrouillé.' : '🔓 Salon déverrouillé.');
    }

    if (interaction.commandName === 'nick') {
      if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageNicknames)) {
        return interaction.reply({ content: '❌ Permission Gérer les pseudos requise.', ephemeral: true });
      }
      const user = interaction.options.getUser('membre', true);
      const nickname = interaction.options.getString('surnom', true);
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member || !member.manageable) return interaction.reply({ content: '❌ Je ne peux pas modifier ce membre.', ephemeral: true });
      await member.setNickname(nickname);
      return interaction.reply('✏️ Surnom de **' + user.tag + '** changé en **' + nickname + '**.');
    }

    if (interaction.commandName === 'role') {
      if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageRoles)) {
        return interaction.reply({ content: '❌ Permission Gérer les rôles requise.', ephemeral: true });
      }
      const action = interaction.options.getString('action', true);
      const user = interaction.options.getUser('membre', true);
      const role = interaction.options.getRole('role', true);
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member) return interaction.reply({ content: '❌ Membre introuvable.', ephemeral: true });
      if (role.position >= interaction.guild.members.me.roles.highest.position) {
        return interaction.reply({ content: '❌ Ce rôle est au-dessus ou au même niveau que mon rôle.', ephemeral: true });
      }
      if (action === 'add') await member.roles.add(role);
      else await member.roles.remove(role);
      return interaction.reply((action === 'add' ? '✅ Rôle ajouté à ' : '✅ Rôle retiré de ') + '**' + user.tag + '** : ' + role.toString());
    }

    if (interaction.commandName === 'announce') {
      if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageMessages)) {
        return interaction.reply({ content: '❌ Permission Gérer les messages requise.', ephemeral: true });
      }
      const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('📢 ' + interaction.options.getString('titre', true))
        .setDescription(interaction.options.getString('message', true))
        .setFooter({ text: 'Route 68 • Annonce' })
        .setTimestamp();
      return interaction.reply({ embeds: [embed] });
    }

    if (interaction.commandName === 'membercount') {
      return interaction.reply('👥 **' + interaction.guild.memberCount + '** membres sur **' + interaction.guild.name + '**.');
    }

    if (interaction.commandName === 'ticketinfo') {
      const topic = interaction.channel?.topic || '';
      if (!topic.startsWith('DM_TICKET:')) {
        return interaction.reply({ content: '❌ Ce salon n’est pas un ticket MP.', ephemeral: true });
      }
      const data = parseTicketTopic(topic);
      const userId = data.userId;
      const user = await client.users.fetch(userId).catch(() => null);
      const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('🎫 Informations du ticket')
        .addFields(
          { name: 'Utilisateur', value: user ? '<@' + user.id + '>' : userId, inline: true },
          { name: 'ID', value: userId, inline: true },
          { name: 'Salon', value: interaction.channel.toString(), inline: true },
          { name: 'Catégorie', value: ticketSubjectLabel(data.subject), inline: false },
          { name: 'Responsable', value: data.claimedBy ? '<@' + data.claimedBy + '>' : 'En attente', inline: true }
        )
        .setTimestamp();
      return interaction.reply({ embeds: [embed], ephemeral: true });
    }

    if (interaction.commandName === 'ticketpanel') {
      if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild)) {
        return interaction.reply({ content: '❌ Permission Gérer le serveur requise.', ephemeral: true });
      }

      await interaction.deferReply({ ephemeral: true });
      await interaction.channel.send(buildTicketPanel());
      return interaction.editReply({ content: '✅ Panneau de tickets envoyé.' });
    }

    if (interaction.commandName === 'close') {
      const channel = interaction.channel;
      const data = parseTicketTopic(channel?.topic || '');
      if (!data) {
        return interaction.reply({ content: '❌ Cette commande doit être utilisée dans un ticket MP.', ephemeral: true });
      }
      if (!canCloseTicket(interaction, channel, data)) {
        return interaction.reply({ content: '❌ Seuls l’auteur du ticket et le staff peuvent le fermer.', ephemeral: true });
      }
      return showCloseTicketModal(interaction, channel);
    }

  } catch (e) {
    console.error('[COMMAND ERROR]', e);
    if (interaction.deferred && !interaction.replied) {
      return interaction.editReply({ content: '❌ L’action a échoué. Si tu fermais un ticket, le salon est conservé tant que son archivage n’a pas réussi.' }).catch(() => {});
    }
    if (interaction.replied) {
      return interaction.followUp({ content: '❌ Une erreur est survenue.', ephemeral: true }).catch(() => {});
    }
    return interaction.reply({ content: '❌ Une erreur est survenue.', ephemeral: true }).catch(() => {});
  }
}


client.on('interactionCreate', async interaction => {
  const id = interaction.customId || '';
  const serialized = id === 'claim_dm_ticket' || id === 'open_dm_ticket' ||
    id.startsWith('open_ticket_modal:') || id.startsWith('close_dm_ticket_modal');
  if (!serialized) return handleInteraction(interaction);
  try {
    await interaction.deferReply({ ephemeral: true });
    const guild = interaction.guild || await getMainGuild();
    const channelId = id.startsWith('close_dm_ticket_modal:') ? id.split(':')[1] : null;
    const channel = channelId ? await guild?.channels.fetch(channelId).catch(() => null) : interaction.channel;
    const data = parseTicketTopic(channel?.topic || '');
    const key = (guild?.id || 'none') + ':' + (data?.userId || interaction.user.id);
    await withTicketLock(key, () => handleInteraction(interaction));
  } catch (error) {
    console.error('[TICKET INTERACTION]', error.message);
    const reply = { content: '❌ Impossible de traiter cette action. Réessaie dans quelques instants.' };
    if (interaction.deferred) await interaction.editReply(reply).catch(() => {});
    else await interaction.reply({ ...reply, ephemeral: true }).catch(() => {});
  }
});

client.on('messageCreate', async message => {
  try {
    if (message.author.bot) return;

    console.log('[MESSAGE]', message.channel.type === ChannelType.DM ? 'DM' : 'GUILD', message.author.tag || message.author.username);

    if (message.channel.type === ChannelType.DM) {
      const guild = await getMainGuild();
      await withTicketLock((guild?.id || 'none') + ':' + message.author.id, () => relayDmToTicket(message));
      return;
    }

    if (message.channel.type === ChannelType.GuildText && message.channel.topic?.startsWith('DM_TICKET:')) {
      const data = parseTicketTopic(message.channel.topic);
      if (!data?.userId) return;
      if (!isTicketStaff(message.member, message.guild)) return;
      await withTicketLock(message.guild.id + ':' + data.userId, async () => {
        const channel = await message.guild.channels.fetch(message.channel.id).catch(() => null);
        if (parseTicketTopic(channel?.topic || '')) await relayStaffToUser(message, data.userId);
      });
    }
  } catch (e) {
    console.error('[TICKET MP]', e);
  }
});

// discord.js handles normal gateway reconnections. Only restart if recovery stalls.
let stopping = false;
let retryTimer;
let loginInProgress = false;
let attempts = 0;
let offlineSince = Date.now();

function shutdown(code) {
  if (stopping) return;
  stopping = true;
  clearTimeout(retryTimer);
  clearInterval(connectionWatchdog);
  clearInterval(keepAliveTimer);
  const deadline = setTimeout(() => process.exit(code), 5000);
  deadline.unref();
  Promise.resolve(client.destroy()).catch(() => {}).finally(() => {
    server.close(() => process.exit(code));
  });
}

client.on(Events.ClientReady, () => {
  offlineSince = null;
  attempts = 0;
});
client.on(Events.ShardReconnecting, shardId => {
  offlineSince ??= Date.now();
  console.warn('[DISCORD] Reconnexion du shard', shardId);
});
client.on(Events.ShardDisconnect, (event, shardId) => {
  offlineSince ??= Date.now();
  console.warn('[DISCORD] Déconnexion du shard', shardId, 'code', event.code);
});
client.on(Events.ShardResume, shardId => {
  console.log('[DISCORD] Connexion rétablie du shard', shardId);
});
client.on(Events.ShardError, error => console.error('[DISCORD] Gateway:', error.message));
client.on(Events.Error, error => console.error('[DISCORD]', error.message));
client.on(Events.Invalidated, () => {
  console.error('[DISCORD] Session invalidée, redémarrage du processus.');
  shutdown(1);
});

const connectionWatchdog = setInterval(() => {
  if (stopping) return;
  if (client.isReady()) {
    offlineSince = null;
    return;
  }
  offlineSince ??= Date.now();
  if (Date.now() - offlineSince >= 180000) {
    console.error('[DISCORD] Hors ligne depuis 3 minutes, redémarrage du processus.');
    shutdown(1);
  }
}, 15000);
connectionWatchdog.unref();

// Best-effort activity while this process is running; cannot wake a stopped instance.
let keepAliveTimer;
let keepAliveInProgress = false;
const renderUrl = process.env.RENDER_EXTERNAL_URL;
if (renderUrl && process.env.KEEP_ALIVE_ENABLED !== 'false') {
  try {
    const target = new URL('/', renderUrl);
    if (target.protocol === 'https:' && target.hostname.endsWith('.onrender.com')) {
      keepAliveTimer = setInterval(async () => {
        if (stopping || keepAliveInProgress) return;
        keepAliveInProgress = true;
        try {
          const response = await fetch(target, {
            signal: AbortSignal.timeout(10000),
            headers: { 'User-Agent': 'Route 68-KeepAlive/1.0' }
          });
          await response.body?.cancel();
          if (!response.ok) console.warn('[WEB] Maintien actif: HTTP', response.status);
        } catch (error) {
          if (!stopping) console.warn('[WEB] Maintien actif:', error.message);
        } finally {
          keepAliveInProgress = false;
        }
      }, 300000);
      keepAliveTimer.unref();
      console.log('[WEB] Maintien actif toutes les 5 minutes (sans garantie sur Render gratuit).');
    }
  } catch {
    console.warn('[WEB] Adresse Render invalide, maintien actif désactivé.');
  }
}

const token = process.env.DISCORD_BOT_TOKEN;
async function connectDiscord() {
  if (stopping || loginInProgress || client.isReady()) return;
  loginInProgress = true;
  try {
    await client.login(token);
    attempts = 0;
  } catch (error) {
    console.error('[DISCORD] Connexion impossible:', error.message);
    if (['TokenInvalid', 'DisallowedIntents', 'InvalidIntents'].includes(error.code)) {
      console.error('[DISCORD] Vérifiez le token et les intents dans la configuration.');
      shutdown(1);
      return;
    }
    const delay = Math.min(5000 * (2 ** Math.min(attempts++, 4)), 60000);
    console.warn('[DISCORD] Nouvelle tentative dans', delay / 1000, 'secondes.');
    if (!stopping) retryTimer = setTimeout(connectDiscord, delay);
  } finally {
    loginInProgress = false;
  }
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

if (!token) {
  console.error('[DISCORD] Variable DISCORD_BOT_TOKEN manquante.');
  shutdown(1);
} else {
  void connectDiscord();
}
