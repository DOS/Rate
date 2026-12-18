import {
  sanitizeCustomFields,
  type CustomFields,
  type CustomFieldValue,
} from '@repo/shared-data/rules';
import {
  localizeBankSavingsText,
  localizeBankTenorLabel,
} from './bank-savings-locale';
import { isVietnamese } from './content-lang';
import { NBSP } from './locale-format';
import { localizeVietnamCityNames } from './vietnam-city-names';
import { type RateLocale, normalizeRateLocale } from './rate-i18n';
import { trimOuterChars } from './string-trim';

export interface CustomFieldDisplayRow {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  /** Language tag when an untranslated raw string differs from the active page locale. */
  readonly lang?: 'en' | 'vi';
  /** Parsed numeric value for compare winner highlighting when the field is comparable. */
  readonly numericValue?: number;
  /** Direction for compare winner highlighting (`true` = higher wins, `false` = lower wins). */
  readonly higherIsBetter?: boolean;
}

export type CustomFieldExportRow = [string, string, string];

type LocalizedText = Readonly<Record<RateLocale, string>>;

interface CustomFieldMeta {
  readonly labels: LocalizedText;
  readonly kind?:
    | 'text'
    | 'number'
    | 'vnd'
    | 'percent'
    | 'percent_yearly'
    | 'boolean'
    | 'enum'
    | 'list'
    | 'country'
    | 'energy_rating'
    | 'star_tier'
    | 'age_months'
    | 'months';
  readonly unit?:
    string | LocalizedText | ((count: number, locale: RateLocale) => string);
  readonly boolLabels?: Readonly<{
    true: LocalizedText;
    false: LocalizedText;
  }>;
  readonly enumMap?: Readonly<Record<string, LocalizedText>>;
  readonly higherIsBetter?: boolean;
}

const YES_NO_LABELS: Readonly<{ true: LocalizedText; false: LocalizedText }> = {
  true: { vi: 'Có', en: 'Yes', cs: 'Ano' },
  false: { vi: 'Không', en: 'No', cs: 'Ne' },
};

const TWO_WAY_LABELS: Readonly<{ true: LocalizedText; false: LocalizedText }> =
  {
    true: {
      vi: '2 chiều (làm lạnh & sưởi)',
      en: '2-way (cooling & heating)',
      cs: 'Dvoucestná',
    },
    false: {
      vi: '1 chiều (chỉ làm lạnh)',
      en: '1-way (cooling only)',
      cs: 'Jednocestná',
    },
  };

const CURVED_LABELS: Readonly<{ true: LocalizedText; false: LocalizedText }> = {
  true: { vi: 'Màn hình cong', en: 'Curved', cs: 'Zakřivený' },
  false: { vi: 'Màn hình phẳng', en: 'Flat', cs: 'Plochý' },
};

const DOOR_STYLE_ENUM: Readonly<Record<string, LocalizedText>> = {
  side_by_side: {
    vi: 'Side by Side',
    en: 'Side-by-side',
    cs: 'Americká (Side-by-Side)',
  },
  french_door: {
    vi: 'French Door',
    en: 'French door',
    cs: 'French Door',
  },
  french: {
    vi: 'French Door',
    en: 'French door',
    cs: 'French Door',
  },
  multidoor: {
    vi: 'Nhiều cửa (Multidoor)',
    en: 'Multi-door',
    cs: 'Vícedveřová',
  },
  multi_door: {
    vi: 'Nhiều cửa (Multidoor)',
    en: 'Multi-door',
    cs: 'Vícedveřová',
  },
  ngan_da_duoi: {
    vi: 'Ngăn đá dưới',
    en: 'Bottom freezer',
    cs: 'Mrazák dole',
  },
  bottom_freezer: {
    vi: 'Ngăn đá dưới',
    en: 'Bottom freezer',
    cs: 'Mrazák dole',
  },
  ngan_da_tren: {
    vi: 'Ngăn đá trên',
    en: 'Top freezer',
    cs: 'Mrazák nahoře',
  },
  top_freezer: {
    vi: 'Ngăn đá trên',
    en: 'Top freezer',
    cs: 'Mrazák nahoře',
  },
  mini: {
    vi: 'Tủ lạnh mini',
    en: 'Mini fridge',
    cs: 'Minilednice',
  },
};

const DRUM_TYPE_ENUM: Readonly<Record<string, LocalizedText>> = {
  front_load: {
    vi: 'Cửa trước (lồng ngang)',
    en: 'Front-load',
    cs: 'Přední plnění',
  },
  top_load: {
    vi: 'Cửa trên (lồng đứng)',
    en: 'Top-load',
    cs: 'Horní plnění',
  },
  washer_dryer: {
    vi: 'Giặt sấy kết hợp',
    en: 'Washer-dryer',
    cs: 'Pračka se sušičkou',
  },
  mini: {
    vi: 'Máy giặt mini',
    en: 'Mini washer',
    cs: 'Mini pračka',
  },
};

const ACCOUNT_TYPE_ENUM: Readonly<Record<string, LocalizedText>> = {
  online: {
    vi: 'Gửi trực tuyến',
    en: 'Online',
    cs: 'Online',
  },
  counter: {
    vi: 'Tại quầy',
    en: 'Over-the-counter',
    cs: 'Na pobočce',
  },
};

const PACKAGE_KIND_ENUM: Readonly<Record<string, LocalizedText>> = {
  fiber: {
    vi: 'Cáp quang',
    en: 'Fiber broadband',
    cs: 'Optický internet',
  },
  mobile_data: {
    vi: 'Data di động',
    en: 'Mobile data',
    cs: 'Mobilní data',
  },
  combo: {
    vi: 'Combo Internet & Truyền hình',
    en: 'Internet & TV combo',
    cs: 'Balíček internet a TV',
  },
};

const BILLING_CYCLE_ENUM: Readonly<Record<string, LocalizedText>> = {
  monthly: {
    vi: 'Hàng tháng',
    en: 'Monthly',
    cs: 'Měsíčně',
  },
  quarterly: {
    vi: 'Hàng quý',
    en: 'Quarterly',
    cs: 'Čtvrtletně',
  },
  semiannual: {
    vi: '6 tháng',
    en: 'Semi-annual',
    cs: 'Pololetně',
  },
  semi_annual: {
    vi: '6 tháng',
    en: 'Semi-annual',
    cs: 'Pololetně',
  },
  annual: {
    vi: 'Hàng năm',
    en: 'Annual',
    cs: 'Ročně',
  },
  yearly: {
    vi: 'Hàng năm',
    en: 'Yearly',
    cs: 'Ročně',
  },
};

const PRODUCT_FORM_ENUM: Readonly<Record<string, LocalizedText>> = {
  sunscreen: {
    vi: 'Kem chống nắng',
    en: 'Sunscreen',
    cs: 'Opalovací krém',
  },
  micellar_water: {
    vi: 'Nước tẩy trang',
    en: 'Micellar water',
    cs: 'Micelární voda',
  },
  cleanser: {
    vi: 'Sữa rửa mặt',
    en: 'Cleanser',
    cs: 'Čisticí přípravek',
  },
  serum: {
    vi: 'Tinh chất (Serum)',
    en: 'Serum',
    cs: 'Sérum',
  },
  mask: {
    vi: 'Mặt nạ',
    en: 'Mask',
    cs: 'Pleťová maska',
  },
  toner: {
    vi: 'Nước cân bằng (Toner)',
    en: 'Toner',
    cs: 'Tonikum',
  },
  lotion: {
    vi: 'Sữa dưỡng (Lotion)',
    en: 'Lotion',
    cs: 'Pleťové mléko',
  },
  scrub: {
    vi: 'Tẩy tế bào chết',
    en: 'Exfoliating scrub',
    cs: 'Peeling',
  },
  balm: {
    vi: 'Sáp dưỡng',
    en: 'Balm',
    cs: 'Balzám',
  },
  gel: {
    vi: 'Gel dưỡng',
    en: 'Gel',
    cs: 'Gel',
  },
  cream: {
    vi: 'Kem dưỡng',
    en: 'Cream',
    cs: 'Krém',
  },
  wash: {
    vi: 'Gel rửa mặt / Sữa tắm',
    en: 'Wash',
    cs: 'Mycí gel',
  },
};

const SKIN_TYPE_ENUM: Readonly<Record<string, LocalizedText>> = {
  da_dau_mun: {
    vi: 'Da dầu mụn',
    en: 'Oily & acne-prone skin',
    cs: 'Mastná a aknózní pleť',
  },
  oily_acne: {
    vi: 'Da dầu mụn',
    en: 'Oily & acne-prone skin',
    cs: 'Mastná a aknózní pleť',
  },
  da_nhay_cam: {
    vi: 'Da nhạy cảm',
    en: 'Sensitive skin',
    cs: 'Citlivá pleť',
  },
  sensitive: {
    vi: 'Da nhạy cảm',
    en: 'Sensitive skin',
    cs: 'Citlivá pleť',
  },
  da_kho: {
    vi: 'Da khô',
    en: 'Dry skin',
    cs: 'Suchá pleť',
  },
  dry: {
    vi: 'Da khô',
    en: 'Dry skin',
    cs: 'Suchá pleť',
  },
  da_hon_hop: {
    vi: 'Da hỗn hợp',
    en: 'Combination skin',
    cs: 'Smíšená pleť',
  },
  combination: {
    vi: 'Da hỗn hợp',
    en: 'Combination skin',
    cs: 'Smíšená pleť',
  },
  moi_loai_da: {
    vi: 'Mọi loại da',
    en: 'All skin types',
    cs: 'Všechny typy pleti',
  },
  all_skin_types: {
    vi: 'Mọi loại da',
    en: 'All skin types',
    cs: 'Všechny typy pleti',
  },
  da_dau: {
    vi: 'Da dầu',
    en: 'Oily skin',
    cs: 'Mastná pleť',
  },
  oily: {
    vi: 'Da dầu',
    en: 'Oily skin',
    cs: 'Mastná pleť',
  },
  da_thuong: {
    vi: 'Da thường',
    en: 'Normal skin',
    cs: 'Normální pleť',
  },
  normal: {
    vi: 'Da thường',
    en: 'Normal skin',
    cs: 'Normální pleť',
  },
};

const MOTHER_BABY_PRODUCT_TYPE_ENUM: Readonly<Record<string, LocalizedText>> = {
  formula_milk: {
    vi: 'Sữa bột công thức',
    en: 'Infant formula',
    cs: 'Kojenecká výživa',
  },
  liquid_milk: {
    vi: 'Sữa pha sẵn',
    en: 'Ready-to-feed milk',
    cs: 'Tekuté kojenecké mléko',
  },
  diaper: {
    vi: 'Tã bỉm',
    en: 'Diaper',
    cs: 'Plenky',
  },
  feeding_bottle: {
    vi: 'Bình sữa',
    en: 'Feeding bottle',
    cs: 'Kojenecká láhev',
  },
  pacifier_teat: {
    vi: 'Ti giả & Núm ti',
    en: 'Pacifier & teat',
    cs: 'Dudlík a savička',
  },
  baby_food: {
    vi: 'Thực phẩm ăn dặm',
    en: 'Baby food',
    cs: 'Dětská výživa',
  },
};

const DOSAGE_FORM_ENUM: Readonly<Record<string, LocalizedText>> = {
  effervescent: {
    vi: 'Viên sủi',
    en: 'Effervescent tablet',
    cs: 'Šumivá tableta',
  },
  softgel: {
    vi: 'Viên nang mềm',
    en: 'Softgel',
    cs: 'Měkká tobolka',
  },
  capsule: {
    vi: 'Viên nang',
    en: 'Capsule',
    cs: 'Kapsle',
  },
  tablet: {
    vi: 'Viên nén',
    en: 'Tablet',
    cs: 'Tableta',
  },
  liquid: {
    vi: 'Dạng lỏng / Siro',
    en: 'Liquid',
    cs: 'Tekutá forma',
  },
  gummy: {
    vi: 'Kẹo dẻo',
    en: 'Gummy',
    cs: 'Žvýkací bonbóny',
  },
  powder: {
    vi: 'Dạng bột',
    en: 'Powder',
    cs: 'Prášek',
  },
  drops: {
    vi: 'Dạng nhỏ giọt',
    en: 'Drops',
    cs: 'Kapky',
  },
  spray: {
    vi: 'Dạng xịt',
    en: 'Spray',
    cs: 'Sprej',
  },
};

const TARGET_BENEFIT_ENUM: Readonly<Record<string, LocalizedText>> = {
  bone_joint: {
    vi: 'Xương khớp',
    en: 'Bone & joint health',
    cs: 'Kosti a klouby',
  },
  energy_vitality: {
    vi: 'Năng lượng & Sức bền',
    en: 'Energy & vitality',
    cs: 'Energie a vitalita',
  },
  immunity: {
    vi: 'Tăng đề kháng',
    en: 'Immune support',
    cs: 'Imunita',
  },
  digestive_gut: {
    vi: 'Tiêu hóa & Đường ruột',
    en: 'Digestive & gut health',
    cs: 'Trávení a střevní mikroflóra',
  },
  brain_sleep: {
    vi: 'Trí não & Giấc ngủ',
    en: 'Brain & sleep support',
    cs: 'Mozek a spánek',
  },
  heart_eye: {
    vi: 'Tim mạch & Thị lực',
    en: 'Heart & eye health',
    cs: 'Srdce a zrak',
  },
  women_hormone: {
    vi: 'Nội tiết & Sức khỏe phụ nữ',
    en: "Women's health & hormones",
    cs: 'Zdraví žen a hormony',
  },
  liver: {
    vi: 'Hỗ trợ gan',
    en: 'Liver support',
    cs: 'Podpora jater',
  },
  skin_beauty: {
    vi: 'Làm đẹp da, tóc & móng',
    en: 'Skin, hair & nail beauty',
    cs: 'Krása pleti, vlasů a nehtů',
  },
};

const CAMERA_TYPE_ENUM: Readonly<Record<string, LocalizedText>> = {
  mirrorless: {
    vi: 'Máy ảnh không gương lật (Mirrorless)',
    en: 'Mirrorless',
    cs: 'Bezzrcadlovka',
  },
  dslr: {
    vi: 'Máy ảnh DSLR',
    en: 'DSLR',
    cs: 'Zrcadlovka (DSLR)',
  },
  action_cam: {
    vi: 'Camera hành động',
    en: 'Action camera',
    cs: 'Akční kamera',
  },
  action_camera: {
    vi: 'Camera hành động',
    en: 'Action camera',
    cs: 'Akční kamera',
  },
  compact: {
    vi: 'Máy ảnh compact',
    en: 'Compact camera',
    cs: 'Kompaktní fotoaparát',
  },
  instant: {
    vi: 'Máy ảnh chụp lấy liền',
    en: 'Instant camera',
    cs: 'Instantní fotoaparát',
  },
  vlog: {
    vi: 'Máy ảnh quay vlog',
    en: 'Vlogging camera',
    cs: 'Vlogovací kamera',
  },
  vlog_camera: {
    vi: 'Máy quay vlog',
    en: 'Vlog camera',
    cs: 'Vlogovací kamera',
  },
  '360_camera': {
    vi: 'Camera 360',
    en: '360 camera',
    cs: '360° kamera',
  },
  cinema: {
    vi: 'Máy quay điện ảnh',
    en: 'Cinema camera',
    cs: 'Filmová kamera',
  },
  medium_format: {
    vi: 'Máy ảnh Medium Format',
    en: 'Medium format',
    cs: 'Středoformátový fotoaparát',
  },
};

const SENSOR_FORMAT_ENUM: Readonly<Record<string, LocalizedText>> = {
  full_frame: { vi: 'Full-Frame', en: 'Full-Frame', cs: 'Full-Frame' },
  aps_c: { vi: 'APS-C', en: 'APS-C', cs: 'APS-C' },
  micro_four_thirds: {
    vi: 'Micro Four Thirds',
    en: 'Micro Four Thirds',
    cs: 'Micro Four Thirds',
  },
  mft: {
    vi: 'Micro Four Thirds',
    en: 'Micro Four Thirds',
    cs: 'Micro Four Thirds',
  },
  medium_format: {
    vi: 'Medium Format',
    en: 'Medium Format',
    cs: 'Střední formát',
  },
  '1_inch': { vi: '1 inch', en: '1 inch', cs: '1 palec' },
  '1_1_1_inch': { vi: '1/1.1-inch', en: '1/1.1-inch', cs: '1/1.1-inch' },
  '1_1_3_inch': { vi: '1/1.3-inch', en: '1/1.3-inch', cs: '1/1.3-inch' },
};

const BANDWIDTH_ENUM: Readonly<Record<string, LocalizedText>> = {
  unlimited: {
    vi: 'Không giới hạn',
    en: 'Unlimited',
    cs: 'Neomezený',
  },
  unmetered: {
    vi: 'Không giới hạn',
    en: 'Unmetered',
    cs: 'Neměřený',
  },
  khong_gioi_han: {
    vi: 'Không giới hạn',
    en: 'Unlimited',
    cs: 'Neomezený',
  },
  shared: {
    vi: 'Chia sẻ',
    en: 'Shared',
    cs: 'Sdílená',
  },
};

const PROPERTY_TYPE_ENUM: Readonly<Record<string, LocalizedText>> = {
  apartment: { vi: 'Chung cư', en: 'Apartment', cs: 'Bytový komplex' },
  urban_area: { vi: 'Khu đô thị', en: 'Urban area', cs: 'Rezidenční čtvrť' },
  townhouse_villa: {
    vi: 'Nhà phố & Biệt thự',
    en: 'Townhouse & villa',
    cs: 'Řadové domy a vily',
  },
  resort: {
    vi: 'Khu nghỉ dưỡng',
    en: 'Resort',
    cs: 'Resort',
  },
  officetel_commercial: {
    vi: 'Thương mại & Officetel',
    en: 'Commercial & officetel',
    cs: 'Komerční a officetel',
  },
  hotel: { vi: 'Khách sạn', en: 'Hotel', cs: 'Hotel' },
  boutique_hotel: {
    vi: 'Khách sạn boutique',
    en: 'Boutique hotel',
    cs: 'Butikový hotel',
  },
  aparthotel: {
    vi: 'Căn hộ khách sạn (Aparthotel)',
    en: 'Aparthotel',
    cs: 'Aparthotel',
  },
  business_hotel: {
    vi: 'Khách sạn doanh nhân',
    en: 'Business hotel',
    cs: 'Byznys hotel',
  },
};

const CUISINE_TYPE_ENUM: Readonly<Record<string, LocalizedText>> = {
  seafood: { vi: 'Hải sản', en: 'Seafood', cs: 'Mořské plody' },
  vegetarian: { vi: 'Món chay', en: 'Vegetarian', cs: 'Vegetariánská' },
  japanese: {
    vi: 'Ẩm thực Nhật Bản',
    en: 'Japanese',
    cs: 'Japonská',
  },
  korean: { vi: 'Ẩm thực Hàn Quốc', en: 'Korean', cs: 'Korejská' },
  chinese: { vi: 'Ẩm thực Trung Hoa', en: 'Chinese', cs: 'Čínská' },
  thai: { vi: 'Ẩm thực Thái Lan', en: 'Thai', cs: 'Thajská' },
  indian: { vi: 'Ẩm thực Ấn Độ', en: 'Indian', cs: 'Indická' },
  italian: { vi: 'Ẩm thực Ý', en: 'Italian', cs: 'Italská' },
  western_steak: {
    vi: 'Món Âu & Bít tết',
    en: 'Western & Steakhouse',
    cs: 'Evropská a steaky',
  },
  hotpot_bbq: {
    vi: 'Lẩu & Nướng BBQ',
    en: 'Hotpot & BBQ',
    cs: 'Hotpot a BBQ',
  },
  vietnamese: {
    vi: 'Ẩm thực Việt Nam',
    en: 'Vietnamese',
    cs: 'Vietnamská',
  },
};

const SERVICE_STYLE_ENUM: Readonly<Record<string, LocalizedText>> = {
  buffet: { vi: 'Buffet tự chọn', en: 'Buffet', cs: 'Bufet' },
  omakase: { vi: 'Omakase', en: 'Omakase', cs: 'Omakase' },
  fine_dining: {
    vi: 'Ẩm thực cao cấp (Fine dining)',
    en: 'Fine dining',
    cs: 'Fine dining',
  },
  fast_casual: {
    vi: 'Ăn nhanh / Fast casual',
    en: 'Fast casual',
    cs: 'Fast casual',
  },
  a_la_carte: {
    vi: 'Gọi món (A la carte)',
    en: 'A la carte',
    cs: 'À la carte',
  },
  street_food: {
    vi: 'Ẩm thực đường phố',
    en: 'Street food',
    cs: 'Street food',
  },
};

const DIETARY_OPTIONS_ENUM: Readonly<Record<string, LocalizedText>> = {
  vegan: { vi: 'Thuần chay', en: 'Vegan', cs: 'Veganské' },
  vegetarian: { vi: 'Chay', en: 'Vegetarian', cs: 'Vegetariánské' },
  halal: { vi: 'Halal', en: 'Halal', cs: 'Halal' },
  gluten_free: { vi: 'Không gluten', en: 'Gluten-free', cs: 'Bezlepkové' },
};

const PLACE_AMENITY_ENUM: Readonly<Record<string, LocalizedText>> = {
  private_room: {
    vi: 'Phòng riêng',
    en: 'Private room',
    cs: 'Soukromý salonek',
  },
  parking: { vi: 'Chỗ đỗ xe', en: 'Parking', cs: 'Parkování' },
  air_conditioning: {
    vi: 'Máy lạnh',
    en: 'Air conditioning',
    cs: 'Klimatizace',
  },
  outdoor_seating: {
    vi: 'Chỗ ngồi ngoài trời',
    en: 'Outdoor seating',
    cs: 'Venkovní posezení',
  },
  delivery: { vi: 'Giao hàng', en: 'Delivery', cs: 'Rozvoz' },
  wi_fi: { vi: 'Wi-Fi', en: 'Wi-Fi', cs: 'Wi-Fi' },
  wifi: { vi: 'Wi-Fi', en: 'Wi-Fi', cs: 'Wi-Fi' },
  '24_7': { vi: 'Mở cửa 24/7', en: '24/7', cs: 'Otevřeno 24/7' },
  pet_friendly: {
    vi: 'Cho phép thú cưng',
    en: 'Pet-friendly',
    cs: 'Vhodné pro mazlíčky',
  },
  swimming_pool: { vi: 'Hồ bơi', en: 'Swimming pool', cs: 'Bazén' },
  gym: { vi: 'Phòng gym', en: 'Gym', cs: 'Posilovna' },
  spa: { vi: 'Spa', en: 'Spa', cs: 'Spa' },
  breakfast_included: {
    vi: 'Bao gồm bữa sáng',
    en: 'Breakfast included',
    cs: 'Snídaně v ceně',
  },
  airport_shuttle: {
    vi: 'Đưa đón sân bay',
    en: 'Airport shuttle',
    cs: 'Letištní transfer',
  },
  beachfront: { vi: 'Giáp biển', en: 'Beachfront', cs: 'Přímo u pláže' },
  kitchen: { vi: 'Bếp riêng', en: 'Kitchen', cs: 'Kuchyň' },
  bbq: { vi: 'Khu nướng BBQ', en: 'BBQ', cs: 'Grilování (BBQ)' },
  balcony_view: {
    vi: 'Ban công / Tầm nhìn đẹp',
    en: 'Balcony / View',
    cs: 'Balkon / Výhled',
  },
  self_check_in: {
    vi: 'Tự check-in',
    en: 'Self check-in',
    cs: 'Samoobslužný check-in',
  },
  installment_plan: {
    vi: 'Hỗ trợ trả góp',
    en: 'Installment plan',
    cs: 'Platba na splátky',
  },
  appointment_booking: {
    vi: 'Đặt lịch hẹn',
    en: 'Appointment booking',
    cs: 'Objednání předem',
  },
  sauna_steam: {
    vi: 'Xông hơi / Sauna',
    en: 'Sauna / Steam',
    cs: 'Sauna / Pára',
  },
  locker_shower: {
    vi: 'Tủ đồ & phòng tắm',
    en: 'Locker & Shower',
    cs: 'Skříňky a sprchy',
  },
  inbody_scan: {
    vi: 'Đo chỉ số InBody',
    en: 'InBody scan',
    cs: 'Měření InBody',
  },
};

const CAFE_STYLE_ENUM: Readonly<Record<string, LocalizedText>> = {
  specialty_roastery: {
    vi: 'Cà phê đặc sản & rang xay',
    en: 'Specialty & roastery',
    cs: 'Výběrová káva a pražírna',
  },
  work_study: {
    vi: 'Làm việc & học tập',
    en: 'Work & study friendly',
    cs: 'Pro práci a studium',
  },
  tea_milk_tea: {
    vi: 'Trà & trà sữa',
    en: 'Tea & milk tea',
    cs: 'Čaj a bubble tea',
  },
  garden_scenic: {
    vi: 'Sân vườn & không gian mở',
    en: 'Garden & scenic',
    cs: 'Zahrada a výhled',
  },
  bakery_cafe: {
    vi: 'Cà phê & tiệm bánh',
    en: 'Bakery cafe',
    cs: 'Kavárna s pekárnou',
  },
  pet_cafe: {
    vi: 'Cà phê thú cưng',
    en: 'Pet cafe',
    cs: 'Kavárna se zvířaty',
  },
};

const DRINK_FOCUS_ENUM: Readonly<Record<string, LocalizedText>> = {
  coffee: { vi: 'Cà phê', en: 'Coffee', cs: 'Káva' },
  matcha: { vi: 'Matcha', en: 'Matcha', cs: 'Matcha' },
  milk_tea: { vi: 'Trà sữa', en: 'Milk tea', cs: 'Mléčný čaj' },
  tea: { vi: 'Trà', en: 'Tea', cs: 'Čaj' },
  bakery: { vi: 'Bánh ngọt', en: 'Bakery', cs: 'Pečivo a zákusky' },
};

const LODGING_TYPE_ENUM: Readonly<Record<string, LocalizedText>> = {
  farmstay: {
    vi: 'Nông trại nghỉ dưỡng (Farmstay)',
    en: 'Farmstay',
    cs: 'Farmstay',
  },
  glamping: {
    vi: 'Lều nghỉ dưỡng (Glamping)',
    en: 'Glamping',
    cs: 'Glamping',
  },
  villa: { vi: 'Biệt thự (Villa)', en: 'Villa', cs: 'Vila' },
  bungalow: { vi: 'Nhà gỗ (Bungalow)', en: 'Bungalow', cs: 'Bungalov' },
  serviced_apartment: {
    vi: 'Căn hộ dịch vụ',
    en: 'Serviced apartment',
    cs: 'Servisovaný apartmán',
  },
  homestay: { vi: 'Homestay', en: 'Homestay', cs: 'Homestay' },
};

const FACILITY_TYPE_ENUM: Readonly<Record<string, LocalizedText>> = {
  hospital: {
    vi: 'Bệnh viện chuyên khoa',
    en: 'Specialty hospital',
    cs: 'Specializovaná nemocnice',
  },
  clinic_chain: {
    vi: 'Hệ thống phòng khám',
    en: 'Clinic chain',
    cs: 'Síť klinik',
  },
  clinic: {
    vi: 'Phòng khám nha khoa',
    en: 'Dental clinic',
    cs: 'Zubní klinika',
  },
  boxing_martial_arts: {
    vi: 'CLB Boxing & Võ thuật',
    en: 'Boxing & martial arts gym',
    cs: 'Klub boxu a bojových umění',
  },
  crossfit_functional: {
    vi: 'Phòng tập CrossFit & Functional',
    en: 'CrossFit & functional training',
    cs: 'CrossFit a funkční trénink',
  },
  fitness_club: {
    vi: 'Trung tâm thể hình (Fitness)',
    en: 'Fitness club',
    cs: 'Fitness centrum',
  },
  yoga_pilates: {
    vi: 'Studio Yoga & Pilates',
    en: 'Yoga & Pilates studio',
    cs: 'Studio jógy a pilates',
  },
  aesthetic_hospital: {
    vi: 'Bệnh viện thẩm mỹ',
    en: 'Aesthetic hospital',
    cs: 'Klinika estetické chirurgie',
  },
  dermatology_clinic: {
    vi: 'Phòng khám da liễu',
    en: 'Dermatology clinic',
    cs: 'Dermatologická klinika',
  },
  aesthetic_center: {
    vi: 'Thẩm mỹ viện',
    en: 'Aesthetic center',
    cs: 'Centrum estetické péče',
  },
  day_spa: {
    vi: 'Spa & Dưỡng sinh',
    en: 'Day spa',
    cs: 'Denní lázně (Spa)',
  },
};

const DENTAL_SERVICES_ENUM: Readonly<Record<string, LocalizedText>> = {
  implant: {
    vi: 'Cấy ghép Implant',
    en: 'Dental implants',
    cs: 'Zubní implantáty',
  },
  orthodontics: {
    vi: 'Chỉnh nha / Niềng răng',
    en: 'Orthodontics',
    cs: 'Ortodoncie (rovnátka)',
  },
  cosmetic_veneers_crowns: {
    vi: 'Bọc răng sứ & Dán sứ',
    en: 'Cosmetic veneers / Crowns',
    cs: 'Fazety a zubní korunky',
  },
  teeth_whitening: {
    vi: 'Tẩy trắng răng',
    en: 'Teeth whitening',
    cs: 'Bělení zubů',
  },
  general_dentistry: {
    vi: 'Nha khoa tổng quát',
    en: 'General dentistry',
    cs: 'Všeobecná stomatologie',
  },
  pediatric_dentistry: {
    vi: 'Nha khoa trẻ em',
    en: 'Pediatric dentistry',
    cs: 'Dětská stomatologie',
  },
};

const DENTAL_EQUIPMENT_ENUM: Readonly<Record<string, LocalizedText>> = {
  ct_cone_beam_3d: {
    vi: 'Chụp CT Cone Beam 3D',
    en: 'CT Cone Beam 3D',
    cs: '3D CBCT rentgen',
  },
  itero_3d_scanner: {
    vi: 'Máy quét dấu răng iTero 3D',
    en: 'iTero / 3D Scanner',
    cs: '3D skener iTero',
  },
  cad_cam: { vi: 'Công nghệ CAD/CAM', en: 'CAD/CAM', cs: 'CAD/CAM' },
};

const TRAINING_PROGRAMS_ENUM: Readonly<Record<string, LocalizedText>> = {
  gym_strength: {
    vi: 'Gym & Tập tạ',
    en: 'Gym / Strength',
    cs: 'Posilovna a silový trénink',
  },
  yoga: { vi: 'Yoga', en: 'Yoga', cs: 'Jóga' },
  pilates: { vi: 'Pilates', en: 'Pilates', cs: 'Pilates' },
  group_classes: {
    vi: 'Lớp tập nhóm (Group X)',
    en: 'Group classes',
    cs: 'Skupinové lekce',
  },
  personal_training_pt: {
    vi: 'Huấn luyện viên cá nhân (PT)',
    en: 'Personal training (PT)',
    cs: 'Osobní trenér (PT)',
  },
  boxing_kickfit: {
    vi: 'Boxing & Kickfit',
    en: 'Boxing / Kickfit',
    cs: 'Box a kickfit',
  },
};

const SPA_TREATMENTS_ENUM: Readonly<Record<string, LocalizedText>> = {
  acne_skincare: {
    vi: 'Trị mụn & Chăm sóc da',
    en: 'Acne & Skincare',
    cs: 'Léčba akné a péče o pleť',
  },
  laser_rejuvenation: {
    vi: 'Laser & Trẻ hóa da',
    en: 'Laser & Rejuvenation',
    cs: 'Laser a omlazení pleti',
  },
  hair_removal: {
    vi: 'Triệt lông',
    en: 'Hair removal',
    cs: 'Odstranění chloupků',
  },
  massage_relaxation: {
    vi: 'Massage & Thư giãn',
    en: 'Massage & Relaxation',
    cs: 'Masáže a relaxace',
  },
  whitening_peel: {
    vi: 'Tắm trắng & Peel da',
    en: 'Whitening & Peel',
    cs: 'Bělení a chemický peeling',
  },
  injectable_filler_botox: {
    vi: 'Tiêm thẩm mỹ (Filler / Botox)',
    en: 'Injectable / Filler / Botox',
    cs: 'Výplně a botox',
  },
};

const ENGLISH_EXAM_TRACKS_ENUM: Readonly<Record<string, LocalizedText>> = {
  ielts: { vi: 'Luyện thi IELTS', en: 'IELTS', cs: 'Příprava na IELTS' },
  toeic: { vi: 'Luyện thi TOEIC', en: 'TOEIC', cs: 'Příprava na TOEIC' },
  toefl: { vi: 'Luyện thi TOEFL', en: 'TOEFL', cs: 'Příprava na TOEFL' },
  cambridge: {
    vi: 'Chứng chỉ Cambridge',
    en: 'Cambridge',
    cs: 'Cambridgeské zkoušky',
  },
  sat: { vi: 'Luyện thi SAT', en: 'SAT', cs: 'Příprava na SAT' },
  communication: {
    vi: 'Tiếng Anh giao tiếp',
    en: 'Communication',
    cs: 'Konverzační angličtina',
  },
  kids_teens: {
    vi: 'Tiếng Anh trẻ em & thiếu niên',
    en: 'Kids & Teens',
    cs: 'Angličtina pro děti a mládež',
  },
  business_english: {
    vi: 'Tiếng Anh thương mại',
    en: 'Business English',
    cs: 'Obchodní angličtina',
  },
};

const ENGLISH_DELIVERY_MODES_ENUM: Readonly<Record<string, LocalizedText>> = {
  in_person: {
    vi: 'Học trực tiếp tại trung tâm',
    en: 'In-person',
    cs: 'Prezenční výuka',
  },
  online: {
    vi: 'Học trực tuyến (Online)',
    en: 'Online',
    cs: 'Online výuka',
  },
  '1_on_1': {
    vi: 'Kèm 1-1',
    en: '1-on-1',
    cs: 'Individuální výuka (1 na 1)',
  },
};

const REAL_ESTATE_LEGAL_STATUS_ENUM: Readonly<Record<string, LocalizedText>> = {
  pink_book_ready: {
    vi: 'Đã có sổ hồng',
    en: 'Pink book issued',
    cs: 'List vlastnictví vydán',
  },
  pink_book_in_progress: {
    vi: 'Đang làm sổ hồng',
    en: 'Pink book in progress',
    cs: 'List vlastnictví v řízení',
  },
  spa_signed: {
    vi: 'Hợp đồng mua bán',
    en: 'Sales & Purchase Agreement',
    cs: 'Kupní smlouva',
  },
  construction_permit: {
    vi: 'Có giấy phép xây dựng',
    en: 'Construction permit',
    cs: 'Stavební povolení',
  },
  in_review: {
    vi: 'Đang hoàn thiện pháp lý',
    en: 'Legal review in progress',
    cs: 'Právní schvalování',
  },
  fifty_year_ownership: {
    vi: 'Sở hữu 50 năm',
    en: '50-year ownership',
    cs: 'Vlastnictví na 50 let',
  },
};

const REAL_ESTATE_ORIGIN_TYPE_ENUM: Readonly<Record<string, LocalizedText>> = {
  domestic: {
    vi: 'Trong nước',
    en: 'Domestic',
    cs: 'Domácí',
  },
  foreign: {
    vi: 'Nước ngoài',
    en: 'Foreign',
    cs: 'Zahraniční',
  },
  joint_venture: {
    vi: 'Liên doanh',
    en: 'Joint venture',
    cs: 'Společný podnik',
  },
};

const REAL_ESTATE_CAPACITY_GRADE_ENUM: Readonly<Record<string, LocalizedText>> =
  {
    grade_1: { vi: 'Hạng I', en: 'Grade I', cs: 'Třída I' },
    grade_2: { vi: 'Hạng II', en: 'Grade II', cs: 'Třída II' },
    grade_3: { vi: 'Hạng III', en: 'Grade III', cs: 'Třída III' },
  };

const REAL_ESTATE_OPERATION_STANDARD_ENUM: Readonly<
  Record<string, LocalizedText>
> = {
  international: {
    vi: 'Tiêu chuẩn quốc tế',
    en: 'International standard',
    cs: 'Mezinárodní standard',
  },
  japanese: {
    vi: 'Tiêu chuẩn Nhật Bản',
    en: 'Japanese standard',
    cs: 'Japonský standard',
  },
  domestic_premium: {
    vi: 'Cao cấp nội địa',
    en: 'Domestic premium',
    cs: 'Prémiový domácí',
  },
  domestic_standard: {
    vi: 'Tiêu chuẩn nội địa',
    en: 'Domestic standard',
    cs: 'Domácí standard',
  },
};

const BANK_TYPE_ENUM: Readonly<Record<string, LocalizedText>> = {
  state_owned: {
    vi: 'Ngân hàng TM Nhà nước (Big4)',
    en: 'State-owned commercial bank (Big4)',
    cs: 'Státní komerční banka (Big4)',
  },
  joint_stock: {
    vi: 'Ngân hàng TMCP',
    en: 'Joint-stock commercial bank',
    cs: 'Akciová komerční banka',
  },
  foreign: {
    vi: 'Ngân hàng 100% vốn nước ngoài',
    en: 'Wholly foreign-owned bank',
    cs: 'Zahraniční banka',
  },
  digital_bank: {
    vi: 'Ngân hàng số',
    en: 'Digital bank',
    cs: 'Digitální banka',
  },
};

const HOSTING_PROVIDER_TYPE_ENUM: Readonly<Record<string, LocalizedText>> = {
  vn_hosting_vps: {
    vi: 'Hosting & VPS nội địa',
    en: 'Vietnam Hosting & VPS',
    cs: 'Vietnamský hosting a VPS',
  },
  vn_enterprise_cloud: {
    vi: 'Cloud doanh nghiệp & IDC VN',
    en: 'Vietnam Enterprise Cloud & IDC',
    cs: 'Vietnamský firemní cloud a IDC',
  },
  global_cloud: {
    vi: 'Cloud quốc tế (Hyperscaler)',
    en: 'Global Cloud (Hyperscaler)',
    cs: 'Globální cloud (Hyperscaler)',
  },
};

const TELECOM_PROVIDER_TYPE_ENUM: Readonly<Record<string, LocalizedText>> = {
  full_service_carrier: {
    vi: 'Nhà mạng tích hợp (Cáp quang + Di động)',
    en: 'Full-service Carrier (Fiber + Mobile)',
    cs: 'Plnohodnotný operátor (Optika + Mobil)',
  },
  fixed_isp: {
    vi: 'ISP Internet cố định',
    en: 'Fixed Internet ISP',
    cs: 'Poskytovatel pevného internetu',
  },
  mobile_mvno: {
    vi: 'Mạng di động ảo (MVNO)',
    en: 'Mobile MVNO',
    cs: 'Virtuální mobilní operátor (MVNO)',
  },
};

const BANK_BRANCH_TYPE_ENUM: Readonly<Record<string, LocalizedText>> = {
  headquarters: {
    vi: 'Hội sở chính',
    en: 'Headquarters',
    cs: 'Centrála',
  },
  main_branch: {
    vi: 'Chi nhánh chính / Sở giao dịch',
    en: 'Main branch',
    cs: 'Hlavní pobočka',
  },
  branch: {
    vi: 'Chi nhánh / Sở giao dịch',
    en: 'Branch',
    cs: 'Pobočka',
  },
  transaction_office: {
    vi: 'Phòng giao dịch',
    en: 'Transaction Office',
    cs: 'Obchodní místo',
  },
  atm_kiosk: {
    vi: 'Điểm ATM / Kiosk tự động',
    en: 'ATM / Self-service kiosk',
    cs: 'Bankomat / Samoobslužný kiosek',
  },
  priority_lounge: {
    vi: 'Trung tâm khách hàng ưu tiên',
    en: 'Priority banking lounge',
    cs: 'Prémiová pobočka',
  },
};

const BANK_BRANCH_SERVICES_ENUM: Readonly<Record<string, LocalizedText>> = {
  atm: {
    vi: 'Rút tiền ATM',
    en: 'ATM',
    cs: 'Bankomat (ATM)',
  },
  cdm: {
    vi: 'Nộp tiền tự động CDM',
    en: 'Cash deposit (CDM)',
    cs: 'Vkladomat (CDM)',
  },
  teller: {
    vi: 'Giao dịch tại quầy',
    en: 'Teller counter',
    cs: 'Přepážka',
  },
  foreign_exchange: {
    vi: 'Thu đổi ngoại tệ',
    en: 'Foreign exchange',
    cs: 'Směnárna / Devizy',
  },
  safe_deposit: {
    vi: 'Thuê két sắt an toàn',
    en: 'Safe deposit box',
    cs: 'Bezpečnostní schránka',
  },
  wealth_management: {
    vi: 'Quản lý tài sản & ưu tiên',
    en: 'Wealth management',
    cs: 'Správa majetku',
  },
  business_banking: {
    vi: 'Khách hàng doanh nghiệp',
    en: 'Business banking',
    cs: 'Firemní bankovnictví',
  },
  mortgage: {
    vi: 'Vay mua nhà & thế chấp',
    en: 'Mortgage & home loans',
    cs: 'Hypotéky a úvěry',
  },
};

const ATM_24_7_LABELS: Readonly<{ true: LocalizedText; false: LocalizedText }> =
  {
    true: {
      vi: 'Có ATM 24/7',
      en: '24/7 ATM available',
      cs: 'Bankomat 24/7 k dispozici',
    },
    false: {
      vi: 'Không có ATM 24/7',
      en: 'No 24/7 ATM',
      cs: 'Bez bankomatu 24/7',
    },
  };

const CDM_DEPOSIT_LABELS: Readonly<{
  true: LocalizedText;
  false: LocalizedText;
}> = {
  true: {
    vi: 'Có máy nộp tiền CDM',
    en: 'Cash deposit machine (CDM)',
    cs: 'Vkladomat (CDM) k dispozici',
  },
  false: {
    vi: 'Không có máy nộp tiền CDM',
    en: 'No CDM machine',
    cs: 'Bez vkladomatu CDM',
  },
};

const ORIGIN_COUNTRY_ENUM: Readonly<Record<string, LocalizedText>> = {
  vietnam: { vi: 'Việt Nam', en: 'Vietnam', cs: 'Vietnam' },
  viet_nam: { vi: 'Việt Nam', en: 'Vietnam', cs: 'Vietnam' },
  vn: { vi: 'Việt Nam', en: 'Vietnam', cs: 'Vietnam' },
  japan: { vi: 'Nhật Bản', en: 'Japan', cs: 'Japonsko' },
  nhat_ban: { vi: 'Nhật Bản', en: 'Japan', cs: 'Japonsko' },
  nhat: { vi: 'Nhật Bản', en: 'Japan', cs: 'Japonsko' },
  jp: { vi: 'Nhật Bản', en: 'Japan', cs: 'Japonsko' },
  south_korea: { vi: 'Hàn Quốc', en: 'South Korea', cs: 'Jižní Korea' },
  korea: { vi: 'Hàn Quốc', en: 'South Korea', cs: 'Jižní Korea' },
  republic_of_korea: { vi: 'Hàn Quốc', en: 'South Korea', cs: 'Jižní Korea' },
  han_quoc: { vi: 'Hàn Quốc', en: 'South Korea', cs: 'Jižní Korea' },
  kr: { vi: 'Hàn Quốc', en: 'South Korea', cs: 'Jižní Korea' },
  france: { vi: 'Pháp', en: 'France', cs: 'Francie' },
  phap: { vi: 'Pháp', en: 'France', cs: 'Francie' },
  fr: { vi: 'Pháp', en: 'France', cs: 'Francie' },
  germany: { vi: 'Đức', en: 'Germany', cs: 'Německo' },
  duc: { vi: 'Đức', en: 'Germany', cs: 'Německo' },
  de: { vi: 'Đức', en: 'Germany', cs: 'Německo' },
  usa: { vi: 'Mỹ', en: 'United States', cs: 'USA' },
  us: { vi: 'Mỹ', en: 'United States', cs: 'USA' },
  united_states: { vi: 'Mỹ', en: 'United States', cs: 'USA' },
  united_states_of_america: { vi: 'Mỹ', en: 'United States', cs: 'USA' },
  america: { vi: 'Mỹ', en: 'United States', cs: 'USA' },
  my: { vi: 'Mỹ', en: 'United States', cs: 'USA' },
  hoa_ky: { vi: 'Mỹ', en: 'United States', cs: 'USA' },
  australia: { vi: 'Úc', en: 'Australia', cs: 'Austrálie' },
  uc: { vi: 'Úc', en: 'Australia', cs: 'Austrálie' },
  au: { vi: 'Úc', en: 'Australia', cs: 'Austrálie' },
  switzerland: { vi: 'Thụy Sĩ', en: 'Switzerland', cs: 'Švýcarsko' },
  thuy_si: { vi: 'Thụy Sĩ', en: 'Switzerland', cs: 'Švýcarsko' },
  ch: { vi: 'Thụy Sĩ', en: 'Switzerland', cs: 'Švýcarsko' },
  uk: { vi: 'Anh', en: 'United Kingdom', cs: 'Spojené království' },
  united_kingdom: {
    vi: 'Anh',
    en: 'United Kingdom',
    cs: 'Spojené království',
  },
  great_britain: {
    vi: 'Anh',
    en: 'United Kingdom',
    cs: 'Spojené království',
  },
  england: { vi: 'Anh', en: 'United Kingdom', cs: 'Spojené království' },
  anh: { vi: 'Anh', en: 'United Kingdom', cs: 'Spojené království' },
  vuong_quoc_anh: {
    vi: 'Anh',
    en: 'United Kingdom',
    cs: 'Spojené království',
  },
  gb: { vi: 'Anh', en: 'United Kingdom', cs: 'Spojené království' },
  canada: { vi: 'Canada', en: 'Canada', cs: 'Kanada' },
  ca: { vi: 'Canada', en: 'Canada', cs: 'Kanada' },
  new_zealand: { vi: 'New Zealand', en: 'New Zealand', cs: 'Nový Zéland' },
  nz: { vi: 'New Zealand', en: 'New Zealand', cs: 'Nový Zéland' },
  thailand: { vi: 'Thái Lan', en: 'Thailand', cs: 'Thajsko' },
  thai_lan: { vi: 'Thái Lan', en: 'Thailand', cs: 'Thajsko' },
  th: { vi: 'Thái Lan', en: 'Thailand', cs: 'Thajsko' },
  singapore: { vi: 'Singapore', en: 'Singapore', cs: 'Singapur' },
  sg: { vi: 'Singapore', en: 'Singapore', cs: 'Singapur' },
  netherlands: { vi: 'Hà Lan', en: 'Netherlands', cs: 'Nizozemsko' },
  holland: { vi: 'Hà Lan', en: 'Netherlands', cs: 'Nizozemsko' },
  ha_lan: { vi: 'Hà Lan', en: 'Netherlands', cs: 'Nizozemsko' },
  nl: { vi: 'Hà Lan', en: 'Netherlands', cs: 'Nizozemsko' },
  italy: { vi: 'Ý', en: 'Italy', cs: 'Itálie' },
  y: { vi: 'Ý', en: 'Italy', cs: 'Itálie' },
  it: { vi: 'Ý', en: 'Italy', cs: 'Itálie' },
  spain: { vi: 'Tây Ban Nha', en: 'Spain', cs: 'Španělsko' },
  tay_ban_nha: { vi: 'Tây Ban Nha', en: 'Spain', cs: 'Španělsko' },
  es: { vi: 'Tây Ban Nha', en: 'Spain', cs: 'Španělsko' },
  china: { vi: 'Trung Quốc', en: 'China', cs: 'Čína' },
  trung_quoc: { vi: 'Trung Quốc', en: 'China', cs: 'Čína' },
  cn: { vi: 'Trung Quốc', en: 'China', cs: 'Čína' },
  taiwan: { vi: 'Đài Loan', en: 'Taiwan', cs: 'Tchaj-wan' },
  dai_loan: { vi: 'Đài Loan', en: 'Taiwan', cs: 'Tchaj-wan' },
  tw: { vi: 'Đài Loan', en: 'Taiwan', cs: 'Tchaj-wan' },
  malaysia: { vi: 'Malaysia', en: 'Malaysia', cs: 'Malajsie' },
  ireland: { vi: 'Ireland', en: 'Ireland', cs: 'Irsko' },
  ie: { vi: 'Ireland', en: 'Ireland', cs: 'Irsko' },
  denmark: { vi: 'Đan Mạch', en: 'Denmark', cs: 'Dánsko' },
  dan_mach: { vi: 'Đan Mạch', en: 'Denmark', cs: 'Dánsko' },
  dk: { vi: 'Đan Mạch', en: 'Denmark', cs: 'Dánsko' },
  poland: { vi: 'Ba Lan', en: 'Poland', cs: 'Polsko' },
  ba_lan: { vi: 'Ba Lan', en: 'Poland', cs: 'Polsko' },
  pl: { vi: 'Ba Lan', en: 'Poland', cs: 'Polsko' },
  belgium: { vi: 'Bỉ', en: 'Belgium', cs: 'Belgie' },
  bi: { vi: 'Bỉ', en: 'Belgium', cs: 'Belgie' },
  be: { vi: 'Bỉ', en: 'Belgium', cs: 'Belgie' },
  sweden: { vi: 'Thụy Điển', en: 'Sweden', cs: 'Švédsko' },
  thuy_dien: { vi: 'Thụy Điển', en: 'Sweden', cs: 'Švédsko' },
  se: { vi: 'Thụy Điển', en: 'Sweden', cs: 'Švédsko' },
  austria: { vi: 'Áo', en: 'Austria', cs: 'Rakousko' },
  ao: { vi: 'Áo', en: 'Austria', cs: 'Rakousko' },
  at: { vi: 'Áo', en: 'Austria', cs: 'Rakousko' },
  indonesia: { vi: 'Indonesia', en: 'Indonesia', cs: 'Indonésie' },
  india: { vi: 'Ấn Độ', en: 'India', cs: 'Indie' },
  an_do: { vi: 'Ấn Độ', en: 'India', cs: 'Indie' },
  norway: { vi: 'Na Uy', en: 'Norway', cs: 'Norsko' },
  na_uy: { vi: 'Na Uy', en: 'Norway', cs: 'Norsko' },
  russia: { vi: 'Nga', en: 'Russia', cs: 'Rusko' },
  nga: { vi: 'Nga', en: 'Russia', cs: 'Rusko' },
  czech_republic: { vi: 'Cộng hòa Séc', en: 'Czechia', cs: 'Česko' },
  czechia: { vi: 'Cộng hòa Séc', en: 'Czechia', cs: 'Česko' },
  sec: { vi: 'Cộng hòa Séc', en: 'Czechia', cs: 'Česko' },
  cong_hoa_sec: { vi: 'Cộng hòa Séc', en: 'Czechia', cs: 'Česko' },
};

/** Canonical display order for each of the 29 non-core-tech categories. */
export const CATEGORY_CUSTOM_FIELD_ORDER: Readonly<
  Record<string, readonly string[]>
> = {
  'air-conditioners': [
    'capacity_btu',
    'hp_rating',
    'inverter',
    'two_way',
    'refrigerant_gas',
  ],
  refrigerators: ['capacity_liters', 'door_style', 'inverter', 'energy_rating'],
  'washing-machines': [
    'capacity_kg',
    'drum_type',
    'spin_rpm',
    'inverter',
    'washer_dryer',
  ],
  tvs: [
    'screen_size_inch',
    'panel_tech',
    'resolution',
    'refresh_rate_hz',
    'smart_os',
  ],
  'air-purifiers': [
    'cadr_m3h',
    'room_area_m2',
    'filter_grades',
    'noise_db',
    'has_pm25_sensor',
  ],
  'bank-savings': [
    'tenor_label',
    'tenor_months',
    'interest_rate_pct',
    'account_type',
    'product_line',
  ],
  'internet-telecom': [
    'package_kind',
    'package_code',
    'speed',
    'data_quota',
    'duration',
  ],
  'credit-cards': [
    'card_network',
    'card_tier',
    'annual_fee_vnd',
    'annual_fee_waiver_rule',
    'cashback_rate_pct',
    'cashback_cap_vnd',
    'min_income_vnd',
    'fx_fee_pct',
  ],
  'vps-hosting': [
    'vcpu',
    'ram_gb',
    'storage_gb',
    'storage_type',
    'bandwidth',
    'bandwidth_tb',
    'datacenter_location',
    'virtualization',
    'billing_cycle',
  ],
  'real-estate-projects': [
    'property_type',
    'legal_status',
    'legal_verified_at',
    'total_area_ha',
    'building_density_pct',
    'total_towers',
    'total_units',
    'handover_year',
    'management_fee_vnd_m2',
    'parking_ratio',
    'reference_price_m2_range',
    'official_website',
  ],
  'real-estate-developers': [
    'founded_year',
    'headquarters',
    'stock_ticker',
    'origin_type',
    'primary_segment',
    'delivered_projects_count',
    'official_website',
  ],
  'real-estate-contractors': [
    'specialty',
    'capacity_grade',
    'founded_year',
    'stock_ticker',
    'certifications',
    'official_website',
  ],
  'property-management': [
    'operating_standard',
    'active_since_vn',
    'managed_projects_count',
    'management_fee_range_vnd_m2',
    'has_resident_app',
    'building_certifications',
    'official_website',
  ],
  chains: [
    'founded_year',
    'headquarters',
    'origin_type',
    'primary_segment',
    'stock_ticker',
    'official_website',
    'branch_count',
    'primary_sector',
    'sectors',
    'provinces',
  ],
  banks: [
    'bank_type',
    'bank_code',
    'stock_ticker',
    'established_year',
    'headquarters',
    'hotline',
    'official_website',
    'deposit_insurance',
  ],
  'bank-branches': [
    'branch_type',
    'services',
    'atm_24_7',
    'cdm_deposit',
    'open_saturday',
    'has_parking',
  ],
  'hosting-providers': [
    'hosting_provider_type',
    'founded_year',
    'headquarters_city',
    'datacenter_locations',
    'sla_uptime_pct',
    'tier3_datacenter',
    'ipv6_support',
    'support_24_7',
    'official_website',
  ],
  'telecom-providers': [
    'telecom_provider_type',
    'founded_year',
    'headquarters_city',
    'service_lines',
    'hotline',
    'asn_number',
    'official_website',
  ],
  'hospitals-clinics': ['facility_type', 'equipment', 'amenities'],
  schools: ['facility_type', 'facilities', 'amenities'],
  cosmetics: [
    'product_form',
    'volume_ml_g',
    'skin_type',
    'spf_pa',
    'active_ingredients',
    'origin_country',
  ],
  'mother-baby': [
    'product_type',
    'formula_stage',
    'age_range_months',
    'weight_or_size',
    'diaper_count',
    'origin_country',
  ],
  supplements: [
    'dosage_form',
    'serving_size',
    'key_actives',
    'target_benefit',
    'is_otc_safe',
    'origin_country',
  ],
  monitors: [
    'size_inch',
    'panel_type',
    'resolution',
    'refresh_rate_hz',
    'response_time_ms',
    'curved',
    'usb_c_pd_w',
  ],
  cameras: [
    'camera_type',
    'sensor_format',
    'megapixels',
    'video_resolution',
    'lens_mount',
    'ibis',
  ],
  restaurants: [
    'cuisine_type',
    'service_style',
    'dietary_options',
    'amenities',
  ],
  cafes: [
    'cafe_style',
    'drink_focus',
    'has_wifi',
    'has_power_outlets',
    'amenities',
  ],
  hotels: ['property_type', 'star_rating', 'room_count', 'amenities'],
  homestays: ['lodging_type', 'bedroom_count', 'max_guests', 'amenities'],
  'dental-clinics': [
    'facility_type',
    'dental_services',
    'equipment',
    'amenities',
  ],
  'gyms-fitness': [
    'facility_type',
    'training_programs',
    'is_24_7',
    'facilities',
  ],
  'spas-aesthetics': ['facility_type', 'treatments', 'amenities'],
  'english-centers': [
    'exam_tracks',
    'delivery_modes',
    'has_native_teachers',
    'target_score',
  ],
};

/**
 * Keys that identify a row for code, not for a reader: an internal slug is
 * never a spec row (DOS/Rate#2425).
 */
const INTERNAL_CUSTOM_FIELD_KEYS: ReadonlySet<string> = new Set([
  'sector_slug',
]);

/** Metadata dictionary covering all 111 canonical `custom_fields` keys across Waves E1-E6, H-L, and O. */
export const CUSTOM_FIELD_METADATA: Readonly<Record<string, CustomFieldMeta>> =
  {
    // Wave E1: Air conditioners
    capacity_btu: {
      labels: {
        vi: 'Công suất làm lạnh',
        en: 'Cooling capacity',
        cs: 'Chladicí výkon',
      },
      kind: 'number',
      unit: 'BTU',
      higherIsBetter: true,
    },
    hp_rating: {
      labels: {
        vi: 'Công suất (HP)',
        en: 'Horsepower',
        cs: 'Výkon (HP)',
      },
      kind: 'number',
      unit: 'HP',
      higherIsBetter: true,
    },
    inverter: {
      labels: {
        vi: 'Công nghệ Inverter',
        en: 'Inverter technology',
        cs: 'Invertorová technologie',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },
    two_way: {
      labels: {
        vi: 'Chiều hoạt động',
        en: 'Operation mode',
        cs: 'Režim provozu',
      },
      kind: 'boolean',
      boolLabels: TWO_WAY_LABELS,
    },
    refrigerant_gas: {
      labels: {
        vi: 'Loại gas làm lạnh',
        en: 'Refrigerant gas',
        cs: 'Chladivo',
      },
      kind: 'text',
    },

    // Wave E1: Refrigerators
    capacity_liters: {
      labels: {
        vi: 'Dung tích sử dụng',
        en: 'Capacity',
        cs: 'Objem',
      },
      kind: 'number',
      unit: 'L',
      higherIsBetter: true,
    },
    door_style: {
      labels: {
        vi: 'Kiểu thiết kế cửa',
        en: 'Door style',
        cs: 'Typ dveří',
      },
      kind: 'enum',
      enumMap: DOOR_STYLE_ENUM,
    },
    energy_rating: {
      labels: {
        vi: 'Nhãn năng lượng',
        en: 'Energy rating',
        cs: 'Energetický štítek',
      },
      kind: 'energy_rating',
      higherIsBetter: true,
    },

    // Wave E1: Washing machines
    capacity_kg: {
      labels: {
        vi: 'Khối lượng giặt',
        en: 'Wash capacity',
        cs: 'Kapacita praní',
      },
      kind: 'number',
      unit: 'kg',
      higherIsBetter: true,
    },
    drum_type: {
      labels: {
        vi: 'Kiểu lồng giặt',
        en: 'Drum type',
        cs: 'Typ plnění',
      },
      kind: 'enum',
      enumMap: DRUM_TYPE_ENUM,
    },
    spin_rpm: {
      labels: {
        vi: 'Tốc độ quay vắt',
        en: 'Spin speed',
        cs: 'Rychlost odstřeďování',
      },
      kind: 'number',
      unit: { vi: 'vòng/phút', en: 'RPM', cs: 'ot./min' },
      higherIsBetter: true,
    },
    washer_dryer: {
      labels: {
        vi: 'Tích hợp sấy',
        en: 'Washer-dryer combo',
        cs: 'Kombinace se sušičkou',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },

    // Wave E1: TVs
    screen_size_inch: {
      labels: {
        vi: 'Kích thước màn hình',
        en: 'Screen size',
        cs: 'Úhlopříčka obrazovky',
      },
      kind: 'number',
      unit: 'inch',
      higherIsBetter: true,
    },
    panel_tech: {
      labels: {
        vi: 'Công nghệ màn hình',
        en: 'Panel technology',
        cs: 'Technologie panelu',
      },
      kind: 'text',
    },
    resolution: {
      labels: {
        vi: 'Độ phân giải',
        en: 'Resolution',
        cs: 'Rozlišení',
      },
      kind: 'text',
    },
    refresh_rate_hz: {
      labels: {
        vi: 'Tần số quét',
        en: 'Refresh rate',
        cs: 'Obnovovací frekvence',
      },
      kind: 'number',
      unit: 'Hz',
      higherIsBetter: true,
    },
    smart_os: {
      labels: {
        vi: 'Hệ điều hành TV',
        en: 'Smart TV OS',
        cs: 'Operační systém TV',
      },
      kind: 'text',
    },

    // Wave E1: Air purifiers
    cadr_m3h: {
      labels: {
        vi: 'Lưu lượng lọc khí (CADR)',
        en: 'Clean air delivery (CADR)',
        cs: 'Výkon čištění (CADR)',
      },
      kind: 'number',
      unit: 'm³/h',
      higherIsBetter: true,
    },
    room_area_m2: {
      labels: {
        vi: 'Diện tích phòng phù hợp',
        en: 'Recommended room area',
        cs: 'Doporučená plocha místnosti',
      },
      kind: 'number',
      unit: 'm²',
      higherIsBetter: true,
    },
    filter_grades: {
      labels: {
        vi: 'Bộ lọc không khí',
        en: 'Filter grades',
        cs: 'Filtry',
      },
      kind: 'list',
    },
    noise_db: {
      labels: {
        vi: 'Độ ồn hoạt động',
        en: 'Operating noise',
        cs: 'Hlučnost',
      },
      kind: 'number',
      unit: 'dB',
      higherIsBetter: false,
    },
    has_pm25_sensor: {
      labels: {
        vi: 'Cảm biến bụi mịn PM2.5',
        en: 'PM2.5 dust sensor',
        cs: 'Senzor prachu PM2.5',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },

    // Wave E2: Bank savings
    tenor_label: {
      labels: {
        vi: 'Kỳ hạn gửi',
        en: 'Deposit term',
        cs: 'Doba uložení',
      },
      kind: 'text',
    },
    tenor_months: {
      labels: {
        vi: 'Số tháng kỳ hạn',
        en: 'Term length',
        cs: 'Délka v měsících',
      },
      kind: 'months',
    },
    interest_rate_pct: {
      labels: {
        vi: 'Lãi suất tiết kiệm',
        en: 'Interest rate',
        cs: 'Úroková sazba',
      },
      kind: 'percent_yearly',
      higherIsBetter: true,
    },
    account_type: {
      labels: {
        vi: 'Kênh gửi tiết kiệm',
        en: 'Account channel',
        cs: 'Způsob založení',
      },
      kind: 'enum',
      enumMap: ACCOUNT_TYPE_ENUM,
    },
    product_line: {
      labels: {
        vi: 'Dòng sản phẩm',
        en: 'Product line',
        cs: 'Produktová řada',
      },
      kind: 'text',
    },

    // Wave E2: Internet & telecom
    package_kind: {
      labels: {
        vi: 'Loại gói cước',
        en: 'Plan type',
        cs: 'Typ tarifu',
      },
      kind: 'enum',
      enumMap: PACKAGE_KIND_ENUM,
    },
    package_code: {
      labels: {
        vi: 'Mã gói cước',
        en: 'Plan code',
        cs: 'Kód tarifu',
      },
      kind: 'text',
    },
    speed: {
      labels: {
        vi: 'Tốc độ đường truyền',
        en: 'Connection speed',
        cs: 'Rychlost připojení',
      },
      kind: 'text',
    },
    data_quota: {
      labels: {
        vi: 'Lưu lượng data',
        en: 'Data allowance',
        cs: 'Datový limit',
      },
      kind: 'enum',
      enumMap: BANDWIDTH_ENUM,
    },
    duration: {
      labels: {
        vi: 'Chu kỳ sử dụng',
        en: 'Billing period',
        cs: 'Doba platnosti',
      },
      kind: 'text',
    },

    // Wave E5: Credit cards
    card_network: {
      labels: {
        vi: 'Tổ chức thẻ',
        en: 'Card network',
        cs: 'Karetní síť',
      },
      kind: 'text',
    },
    card_tier: {
      labels: {
        vi: 'Hạng thẻ',
        en: 'Card tier',
        cs: 'Úroveň karty',
      },
      kind: 'text',
    },
    annual_fee_vnd: {
      labels: {
        vi: 'Phí thường niên',
        en: 'Annual fee',
        cs: 'Roční poplatek',
      },
      kind: 'vnd',
      higherIsBetter: false,
    },
    annual_fee_waiver_rule: {
      labels: {
        vi: 'Điều kiện miễn phí thường niên',
        en: 'Annual fee waiver',
        cs: 'Podmínka odpuštění poplatku',
      },
      kind: 'text',
    },
    cashback_rate_pct: {
      labels: {
        vi: 'Tỷ lệ hoàn tiền',
        en: 'Cashback rate',
        cs: 'Sazba cashbacku',
      },
      kind: 'percent',
      higherIsBetter: true,
    },
    cashback_cap_vnd: {
      labels: {
        vi: 'Mức hoàn tiền tối đa',
        en: 'Cashback cap',
        cs: 'Limit cashbacku',
      },
      kind: 'vnd',
      higherIsBetter: true,
    },
    min_income_vnd: {
      labels: {
        vi: 'Thu nhập tối thiểu',
        en: 'Minimum income',
        cs: 'Minimální příjem',
      },
      kind: 'vnd',
      higherIsBetter: false,
    },
    fx_fee_pct: {
      labels: {
        vi: 'Phí giao dịch ngoại tệ',
        en: 'Foreign transaction fee',
        cs: 'Poplatek za zahraniční platbu',
      },
      kind: 'percent',
      higherIsBetter: false,
    },

    // Wave E6: VPS & hosting
    vcpu: {
      labels: {
        vi: 'Số nhân vCPU',
        en: 'vCPU cores',
        cs: 'Počet jader vCPU',
      },
      kind: 'number',
      unit: 'vCPU',
      higherIsBetter: true,
    },
    ram_gb: {
      labels: {
        vi: 'Bộ nhớ RAM',
        en: 'Memory (RAM)',
        cs: 'Operační paměť (RAM)',
      },
      kind: 'number',
      unit: 'GB',
      higherIsBetter: true,
    },
    storage_gb: {
      labels: {
        vi: 'Dung lượng lưu trữ',
        en: 'Storage capacity',
        cs: 'Kapacita úložiště',
      },
      kind: 'number',
      unit: 'GB',
      higherIsBetter: true,
    },
    storage_type: {
      labels: {
        vi: 'Loại ổ cứng',
        en: 'Storage type',
        cs: 'Typ úložiště',
      },
      kind: 'text',
    },
    bandwidth: {
      labels: {
        vi: 'Băng thông',
        en: 'Bandwidth',
        cs: 'Přenosová rychlost',
      },
      kind: 'enum',
      enumMap: BANDWIDTH_ENUM,
    },
    bandwidth_tb: {
      labels: {
        vi: 'Lưu lượng truyền tải',
        en: 'Monthly transfer',
        cs: 'Měsíční přenos dat',
      },
      kind: 'number',
      unit: 'TB',
      higherIsBetter: true,
    },
    datacenter_location: {
      labels: {
        vi: 'Vị trí trung tâm dữ liệu',
        en: 'Datacenter location',
        cs: 'Umístění datacentra',
      },
      kind: 'text',
    },
    virtualization: {
      labels: {
        vi: 'Công nghệ ảo hóa',
        en: 'Virtualization',
        cs: 'Virtualizace',
      },
      kind: 'text',
    },
    billing_cycle: {
      labels: {
        vi: 'Chu kỳ thanh toán',
        en: 'Billing cycle',
        cs: 'Fakturační cyklus',
      },
      kind: 'enum',
      enumMap: BILLING_CYCLE_ENUM,
    },

    // Wave E3: Cosmetics
    product_form: {
      labels: {
        vi: 'Kết cấu sản phẩm',
        en: 'Product form',
        cs: 'Typ produktu',
      },
      kind: 'enum',
      enumMap: PRODUCT_FORM_ENUM,
    },
    volume_ml_g: {
      labels: {
        vi: 'Dung tích / Khối lượng',
        en: 'Volume / weight',
        cs: 'Objem / hmotnost',
      },
      kind: 'text',
    },
    skin_type: {
      labels: {
        vi: 'Loại da phù hợp',
        en: 'Skin type',
        cs: 'Typ pleti',
      },
      kind: 'enum',
      enumMap: SKIN_TYPE_ENUM,
    },
    spf_pa: {
      labels: {
        vi: 'Chỉ số chống nắng',
        en: 'Sun protection (SPF/PA)',
        cs: 'Ochranný faktor (SPF/PA)',
      },
      kind: 'text',
    },
    active_ingredients: {
      labels: {
        vi: 'Thành phần hoạt chất',
        en: 'Active ingredients',
        cs: 'Aktivní složky',
      },
      kind: 'list',
    },
    origin_country: {
      labels: {
        vi: 'Xuất xứ',
        en: 'Country of origin',
        cs: 'Země původu',
      },
      kind: 'country',
    },

    // Wave E3: Mother & baby
    product_type: {
      labels: {
        vi: 'Loại sản phẩm',
        en: 'Product type',
        cs: 'Typ produktu',
      },
      kind: 'enum',
      enumMap: MOTHER_BABY_PRODUCT_TYPE_ENUM,
    },
    formula_stage: {
      labels: {
        vi: 'Giai đoạn sữa',
        en: 'Formula stage',
        cs: 'Stupeň mléka',
      },
      kind: 'text',
    },
    age_range_months: {
      labels: {
        vi: 'Độ tuổi phù hợp',
        en: 'Suitable age',
        cs: 'Doporučený věk',
      },
      kind: 'age_months',
    },
    weight_or_size: {
      labels: {
        vi: 'Quy cách / Kích cỡ',
        en: 'Weight or size',
        cs: 'Hmotnost nebo velikost',
      },
      kind: 'text',
    },
    diaper_count: {
      labels: {
        vi: 'Số lượng miếng',
        en: 'Diaper count',
        cs: 'Počet kusů',
      },
      kind: 'number',
      unit: { vi: 'miếng', en: 'pcs', cs: 'ks' },
      higherIsBetter: true,
    },

    // Wave E3: Supplements
    dosage_form: {
      labels: {
        vi: 'Dạng bào chế',
        en: 'Dosage form',
        cs: 'Léková forma',
      },
      kind: 'enum',
      enumMap: DOSAGE_FORM_ENUM,
    },
    serving_size: {
      labels: {
        vi: 'Liều dùng khuyến nghị',
        en: 'Serving size',
        cs: 'Doporučené dávkování',
      },
      kind: 'text',
    },
    key_actives: {
      labels: {
        vi: 'Hoạt chất chính',
        en: 'Key active ingredients',
        cs: 'Klíčové účinné látky',
      },
      kind: 'list',
    },
    target_benefit: {
      labels: {
        vi: 'Công dụng chính',
        en: 'Target benefit',
        cs: 'Cílový přínos',
      },
      kind: 'enum',
      enumMap: TARGET_BENEFIT_ENUM,
    },
    is_otc_safe: {
      labels: {
        vi: 'Không kê đơn (OTC)',
        en: 'Over-the-counter (OTC)',
        cs: 'Volně prodejný (OTC)',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },

    // Wave E6: Monitors
    size_inch: {
      labels: {
        vi: 'Kích thước màn hình',
        en: 'Screen size',
        cs: 'Úhlopříčka obrazovky',
      },
      kind: 'number',
      unit: 'inch',
      higherIsBetter: true,
    },
    panel_type: {
      labels: {
        vi: 'Tấm nền',
        en: 'Panel type',
        cs: 'Typ panelu',
      },
      kind: 'text',
    },
    response_time_ms: {
      labels: {
        vi: 'Thời gian phản hồi',
        en: 'Response time',
        cs: 'Doba odezvy',
      },
      kind: 'number',
      unit: 'ms',
      higherIsBetter: false,
    },
    curved: {
      labels: {
        vi: 'Thiết kế màn hình',
        en: 'Screen curvature',
        cs: 'Zakřivení obrazovky',
      },
      kind: 'boolean',
      boolLabels: CURVED_LABELS,
    },
    usb_c_pd_w: {
      labels: {
        vi: 'Sạc qua USB-C (PD)',
        en: 'USB-C power delivery',
        cs: 'Napájení přes USB-C (PD)',
      },
      kind: 'number',
      unit: 'W',
      higherIsBetter: true,
    },

    // Wave E6: Cameras
    camera_type: {
      labels: {
        vi: 'Loại máy ảnh',
        en: 'Camera type',
        cs: 'Typ fotoaparátu',
      },
      kind: 'enum',
      enumMap: CAMERA_TYPE_ENUM,
    },
    sensor_format: {
      labels: {
        vi: 'Kích thước cảm biến',
        en: 'Sensor format',
        cs: 'Formát snímače',
      },
      kind: 'enum',
      enumMap: SENSOR_FORMAT_ENUM,
    },
    megapixels: {
      labels: {
        vi: 'Độ phân giải cảm biến',
        en: 'Megapixels',
        cs: 'Rozlišení snímače',
      },
      kind: 'number',
      unit: 'MP',
      higherIsBetter: true,
    },
    video_resolution: {
      labels: {
        vi: 'Quay video tối đa',
        en: 'Max video resolution',
        cs: 'Maximální rozlišení videa',
      },
      kind: 'text',
    },
    lens_mount: {
      labels: {
        vi: 'Ngàm ống kính',
        en: 'Lens mount',
        cs: 'Bajonet objektivu',
      },
      kind: 'text',
    },
    ibis: {
      labels: {
        vi: 'Chống rung thân máy (IBIS)',
        en: 'In-body stabilization (IBIS)',
        cs: 'Stabilizace v těle (IBIS)',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },

    // Real Estate Projects & Organizations (DOS/Rate#2082) + Hotels (DOS/Rate#2325)
    property_type: {
      labels: {
        vi: 'Loại hình',
        en: 'Property type',
        cs: 'Typ objektu',
      },
      kind: 'enum',
      enumMap: PROPERTY_TYPE_ENUM,
    },
    legal_status: {
      labels: {
        vi: 'Tình trạng pháp lý',
        en: 'Legal status',
        cs: 'Právní stav',
      },
      kind: 'enum',
      enumMap: REAL_ESTATE_LEGAL_STATUS_ENUM,
    },
    legal_verified_at: {
      labels: {
        vi: 'Cập nhật pháp lý',
        en: 'Legal verification date',
        cs: 'Datum ověření právního stavu',
      },
      kind: 'text',
    },
    total_area_ha: {
      labels: {
        vi: 'Tổng diện tích khu đất',
        en: 'Total land area',
        cs: 'Celková rozloha pozemku',
      },
      kind: 'number',
      unit: 'ha',
    },
    building_density_pct: {
      labels: {
        vi: 'Mật độ xây dựng',
        en: 'Building density',
        cs: 'Hustota zástavby',
      },
      kind: 'percent',
      higherIsBetter: false,
    },
    total_towers: {
      labels: {
        vi: 'Số tòa tháp / phân khu',
        en: 'Total towers',
        cs: 'Počet věží / budov',
      },
      kind: 'number',
    },
    total_units: {
      labels: {
        vi: 'Quy mô căn hộ / sản phẩm',
        en: 'Total units',
        cs: 'Celkový počet jednotek',
      },
      kind: 'number',
    },
    handover_year: {
      labels: {
        vi: 'Năm bàn giao',
        en: 'Handover year',
        cs: 'Rok předání',
      },
      kind: 'text',
    },
    management_fee_vnd_m2: {
      labels: {
        vi: 'Phí quản lý tham khảo',
        en: 'Reference management fee',
        cs: 'Orientační poplatek za správu',
      },
      kind: 'number',
      unit: {
        vi: '₫/m²/tháng',
        en: '₫/m²/mo',
        cs: '₫/m²/měs.',
      },
      higherIsBetter: false,
    },
    parking_ratio: {
      labels: {
        vi: 'Tỷ lệ chỗ đỗ xe',
        en: 'Parking ratio',
        cs: 'Poměr parkovacích míst',
      },
      kind: 'text',
    },
    reference_price_m2_range: {
      labels: {
        vi: 'Khoảng giá tham khảo / m²',
        en: 'Reference price per m²',
        cs: 'Orientační cena za m²',
      },
      kind: 'text',
    },
    founded_year: {
      labels: {
        vi: 'Năm thành lập',
        en: 'Founded',
        cs: 'Rok založení',
      },
      kind: 'text',
    },
    headquarters: {
      labels: {
        vi: 'Trụ sở chính',
        en: 'Headquarters',
        cs: 'Sídlo společnosti',
      },
      kind: 'text',
    },
    stock_ticker: {
      labels: {
        vi: 'Mã chứng khoán',
        en: 'Stock ticker',
        cs: 'Burzovní symbol',
      },
      kind: 'text',
    },
    origin_type: {
      labels: {
        vi: 'Nguồn gốc doanh nghiệp',
        en: 'Company origin',
        cs: 'Původ společnosti',
      },
      kind: 'enum',
      enumMap: REAL_ESTATE_ORIGIN_TYPE_ENUM,
    },
    primary_segment: {
      labels: {
        vi: 'Phân khúc chủ lực',
        en: 'Primary segment',
        cs: 'Hlavní segment',
      },
      kind: 'list',
    },
    // Chain brand profile keys written by the chain rollup (DOS/Rate#2425).
    branch_count: {
      labels: {
        vi: 'Số chi nhánh',
        en: 'Branch count',
        cs: 'Počet poboček',
      },
      kind: 'number',
    },
    primary_sector: {
      labels: {
        vi: 'Ngành chính',
        en: 'Primary sector',
        cs: 'Hlavní odvětví',
      },
      kind: 'text',
    },
    sectors: {
      labels: {
        vi: 'Ngành hoạt động',
        en: 'Sectors',
        cs: 'Odvětví',
      },
      kind: 'list',
    },
    provinces: {
      labels: {
        vi: 'Tỉnh thành',
        en: 'Provinces',
        cs: 'Kraje a města',
      },
      kind: 'list',
    },
    delivered_projects_count: {
      labels: {
        vi: 'Số dự án đã bàn giao',
        en: 'Delivered projects',
        cs: 'Dokončené projekty',
      },
      kind: 'number',
      higherIsBetter: true,
    },
    specialty: {
      labels: {
        vi: 'Hạng mục thi công chính',
        en: 'Specialty',
        cs: 'Specializace stavby',
      },
      kind: 'list',
    },
    capacity_grade: {
      labels: {
        vi: 'Chứng chỉ năng lực xây dựng',
        en: 'Construction capacity grade',
        cs: 'Kvalifikační třída',
      },
      kind: 'enum',
      enumMap: REAL_ESTATE_CAPACITY_GRADE_ENUM,
    },
    certifications: {
      labels: {
        vi: 'Chứng chỉ chuyên môn',
        en: 'Certifications',
        cs: 'Certifikace',
      },
      kind: 'list',
    },
    operating_standard: {
      labels: {
        vi: 'Tiêu chuẩn vận hành',
        en: 'Operating standard',
        cs: 'Standard správy',
      },
      kind: 'enum',
      enumMap: REAL_ESTATE_OPERATION_STANDARD_ENUM,
    },
    active_since_vn: {
      labels: {
        vi: 'Hoạt động tại Việt Nam từ',
        en: 'Active in Vietnam since',
        cs: 'Působí ve Vietnamu od',
      },
      kind: 'text',
    },
    managed_projects_count: {
      labels: {
        vi: 'Số dự án đang vận hành',
        en: 'Managed projects',
        cs: 'Spravované projekty',
      },
      kind: 'number',
      higherIsBetter: true,
    },
    management_fee_range_vnd_m2: {
      labels: {
        vi: 'Khung phí quản lý tham khảo',
        en: 'Management fee range',
        cs: 'Rozpětí poplatku za správu',
      },
      kind: 'text',
    },
    has_resident_app: {
      labels: {
        vi: 'Ứng dụng cư dân',
        en: 'Resident mobile app',
        cs: 'Aplikace pro obyvatele',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },
    building_certifications: {
      labels: {
        vi: 'Chứng nhận quản lý tòa nhà',
        en: 'Building certifications',
        cs: 'Certifikace správy budov',
      },
      kind: 'list',
    },
    official_website: {
      labels: {
        vi: 'Trang web chính thức',
        en: 'Official website',
        cs: 'Oficiální web',
      },
      kind: 'text',
    },

    // Banks (DOS/Rate#2157)
    bank_type: {
      labels: {
        vi: 'Loại hình ngân hàng',
        en: 'Bank type',
        cs: 'Typ banky',
      },
      kind: 'enum',
      enumMap: BANK_TYPE_ENUM,
    },
    bank_code: {
      labels: {
        vi: 'Mã ngân hàng',
        en: 'Bank code',
        cs: 'Kód banky',
      },
      kind: 'text',
    },
    established_year: {
      labels: {
        vi: 'Năm thành lập',
        en: 'Established year',
        cs: 'Rok založení',
      },
      kind: 'text',
    },
    hotline: {
      labels: {
        vi: 'Tổng đài hỗ trợ',
        en: 'Customer hotline',
        cs: 'Zákaznická linka',
      },
      kind: 'text',
    },
    deposit_insurance: {
      labels: {
        vi: 'Bảo hiểm tiền gửi',
        en: 'Deposit insurance',
        cs: 'Pojištění vkladů',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },

    // Bank branches (DOS/Rate#2276, #2356)
    branch_type: {
      labels: {
        vi: 'Loại điểm giao dịch',
        en: 'Branch type',
        cs: 'Typ pobočky',
      },
      kind: 'enum',
      enumMap: BANK_BRANCH_TYPE_ENUM,
    },
    services: {
      labels: {
        vi: 'Dịch vụ tại điểm giao dịch',
        en: 'Branch services',
        cs: 'Služby pobočky',
      },
      kind: 'enum',
      enumMap: BANK_BRANCH_SERVICES_ENUM,
    },
    atm_24_7: {
      labels: {
        vi: 'Cây ATM 24/7',
        en: '24/7 ATM',
        cs: 'Bankomat 24/7',
      },
      kind: 'boolean',
      boolLabels: ATM_24_7_LABELS,
    },
    cdm_deposit: {
      labels: {
        vi: 'Máy nộp tiền CDM',
        en: 'CDM cash deposit',
        cs: 'Vkladomat CDM',
      },
      kind: 'boolean',
      boolLabels: CDM_DEPOSIT_LABELS,
    },
    open_saturday: {
      labels: {
        vi: 'Làm việc thứ Bảy',
        en: 'Open Saturdays',
        cs: 'Otevřeno v sobotu',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },
    has_parking: {
      labels: {
        vi: 'Chỗ đỗ xe',
        en: 'Parking available',
        cs: 'Parkování',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },

    // Hosting & Cloud Providers & Telecom Providers (DOS/Rate#2382)
    hosting_provider_type: {
      labels: {
        vi: 'Phân loại nhà cung cấp',
        en: 'Provider classification',
        cs: 'Typ poskytovatele',
      },
      kind: 'enum',
      enumMap: HOSTING_PROVIDER_TYPE_ENUM,
    },
    telecom_provider_type: {
      labels: {
        vi: 'Phân loại nhà mạng',
        en: 'Carrier classification',
        cs: 'Typ operátora',
      },
      kind: 'enum',
      enumMap: TELECOM_PROVIDER_TYPE_ENUM,
    },
    headquarters_city: {
      labels: {
        vi: 'Trụ sở chính',
        en: 'Headquarters city',
        cs: 'Sídlo',
      },
      kind: 'text',
    },
    datacenter_locations: {
      labels: {
        vi: 'Vị trí Datacenter',
        en: 'Datacenter locations',
        cs: 'Lokality datových center',
      },
      kind: 'list',
    },
    sla_uptime_pct: {
      labels: {
        vi: 'Cam kết Uptime (SLA)',
        en: 'Uptime SLA',
        cs: 'Garantovaná dostupnost (SLA)',
      },
      kind: 'percent',
      higherIsBetter: true,
    },
    tier3_datacenter: {
      labels: {
        vi: 'Datacenter chuẩn Tier 3',
        en: 'Tier 3 Datacenter',
        cs: 'Datové centrum Tier 3',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },
    ipv6_support: {
      labels: {
        vi: 'Hỗ trợ IPv6',
        en: 'IPv6 support',
        cs: 'Podpora IPv6',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },
    support_24_7: {
      labels: {
        vi: 'Hỗ trợ kỹ thuật 24/7',
        en: '24/7 technical support',
        cs: 'Technická podpora 24/7',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },
    service_lines: {
      labels: {
        vi: 'Mảng dịch vụ chính',
        en: 'Service lines',
        cs: 'Hlavní služby',
      },
      kind: 'list',
    },
    asn_number: {
      labels: {
        vi: 'Mã ASN mạng',
        en: 'Network ASN',
        cs: 'Číslo ASN',
      },
      kind: 'text',
    },

    // Wave L: Places (DOS/Rate#2325)
    cuisine_type: {
      labels: {
        vi: 'Loại hình ẩm thực',
        en: 'Cuisine',
        cs: 'Kuchyně',
      },
      kind: 'enum',
      enumMap: CUISINE_TYPE_ENUM,
    },
    service_style: {
      labels: {
        vi: 'Phong cách phục vụ',
        en: 'Service style',
        cs: 'Styl obsluhy',
      },
      kind: 'enum',
      enumMap: SERVICE_STYLE_ENUM,
    },
    dietary_options: {
      labels: {
        vi: 'Chế độ ăn hỗ trợ',
        en: 'Dietary options',
        cs: 'Dietní možnosti',
      },
      kind: 'enum',
      enumMap: DIETARY_OPTIONS_ENUM,
    },
    amenities: {
      labels: {
        vi: 'Tiện ích',
        en: 'Amenities',
        cs: 'Vybavení a služby',
      },
      kind: 'enum',
      enumMap: PLACE_AMENITY_ENUM,
    },
    cafe_style: {
      labels: {
        vi: 'Phong cách quán',
        en: 'Cafe style',
        cs: 'Styl kavárny',
      },
      kind: 'enum',
      enumMap: CAFE_STYLE_ENUM,
    },
    drink_focus: {
      labels: {
        vi: 'Đồ uống chủ đạo',
        en: 'Signature drinks',
        cs: 'Hlavní nápoje',
      },
      kind: 'enum',
      enumMap: DRINK_FOCUS_ENUM,
    },
    has_wifi: {
      labels: {
        vi: 'Wi-Fi',
        en: 'Wi-Fi',
        cs: 'Wi-Fi',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },
    has_power_outlets: {
      labels: {
        vi: 'Ổ cắm điện',
        en: 'Power outlets',
        cs: 'Elektrické zásuvky',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },
    star_rating: {
      labels: {
        vi: 'Hạng sao khách sạn',
        en: 'Hotel star tier',
        cs: 'Kategorie hotelu (hvězdičky)',
      },
      kind: 'star_tier',
      higherIsBetter: true,
    },
    room_count: {
      labels: {
        vi: 'Số lượng phòng',
        en: 'Room count',
        cs: 'Počet pokojů',
      },
      kind: 'number',
      unit: (count, locale) => formatCountUnit(count, locale, ROOM_COUNT_FORMS),
      higherIsBetter: true,
    },
    lodging_type: {
      labels: {
        vi: 'Loại hình lưu trú',
        en: 'Lodging type',
        cs: 'Typ ubytování',
      },
      kind: 'enum',
      enumMap: LODGING_TYPE_ENUM,
    },
    bedroom_count: {
      labels: {
        vi: 'Số phòng ngủ',
        en: 'Bedrooms',
        cs: 'Počet ložnic',
      },
      kind: 'number',
      unit: (count, locale) =>
        formatCountUnit(count, locale, BEDROOM_COUNT_FORMS),
      higherIsBetter: true,
    },
    max_guests: {
      labels: {
        vi: 'Sức chứa tối đa',
        en: 'Max guests',
        cs: 'Maximální počet hostů',
      },
      kind: 'number',
      unit: (count, locale) => formatCountUnit(count, locale, MAX_GUESTS_FORMS),
      higherIsBetter: true,
    },
    facility_type: {
      labels: {
        vi: 'Loại hình cơ sở',
        en: 'Facility type',
        cs: 'Typ zařízení',
      },
      kind: 'enum',
      enumMap: FACILITY_TYPE_ENUM,
    },
    dental_services: {
      labels: {
        vi: 'Dịch vụ nha khoa',
        en: 'Dental services',
        cs: 'Stomatologické služby',
      },
      kind: 'enum',
      enumMap: DENTAL_SERVICES_ENUM,
    },
    equipment: {
      labels: {
        vi: 'Trang thiết bị',
        en: 'Equipment',
        cs: 'Přístrojové vybavení',
      },
      kind: 'enum',
      enumMap: DENTAL_EQUIPMENT_ENUM,
    },
    training_programs: {
      labels: {
        vi: 'Bộ môn & Chương trình tập',
        en: 'Training programs',
        cs: 'Tréninkové programy',
      },
      kind: 'enum',
      enumMap: TRAINING_PROGRAMS_ENUM,
    },
    is_24_7: {
      labels: {
        vi: 'Hoạt động 24/7',
        en: 'Open 24/7',
        cs: 'Otevřeno 24/7',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },
    facilities: {
      labels: {
        vi: 'Cơ sở vật chất',
        en: 'Facilities',
        cs: 'Zázemí a vybavení',
      },
      kind: 'enum',
      enumMap: PLACE_AMENITY_ENUM,
    },
    treatments: {
      labels: {
        vi: 'Liệu trình nổi bật',
        en: 'Treatments',
        cs: 'Nabízené procedury',
      },
      kind: 'enum',
      enumMap: SPA_TREATMENTS_ENUM,
    },
    exam_tracks: {
      labels: {
        vi: 'Lộ trình & Chứng chỉ',
        en: 'Exam tracks & courses',
        cs: 'Zkoušky a kurzy',
      },
      kind: 'enum',
      enumMap: ENGLISH_EXAM_TRACKS_ENUM,
    },
    delivery_modes: {
      labels: {
        vi: 'Hình thức học',
        en: 'Delivery modes',
        cs: 'Forma výuky',
      },
      kind: 'enum',
      enumMap: ENGLISH_DELIVERY_MODES_ENUM,
    },
    has_native_teachers: {
      labels: {
        vi: 'Giáo viên bản ngữ',
        en: 'Native teachers',
        cs: 'Rodilí mluvčí',
      },
      kind: 'boolean',
      boolLabels: YES_NO_LABELS,
    },
    target_score: {
      labels: {
        vi: 'Mục tiêu đầu ra',
        en: 'Target score',
        cs: 'Cílové skóre',
      },
      kind: 'text',
    },
  };

const CATEGORY_GROUP_HEADINGS: Readonly<Record<string, LocalizedText>> = {
  'bank-savings': {
    vi: 'Thông tin kỳ hạn & lãi suất',
    en: 'Term & rate details',
    cs: 'Podmínky a úročení',
  },
  'internet-telecom': {
    vi: 'Thông số gói cước',
    en: 'Plan specifications',
    cs: 'Parametry tarifu',
  },
  'credit-cards': {
    vi: 'Phí & ưu đãi thẻ',
    en: 'Card fees & rewards',
    cs: 'Poplatky a výhody karty',
  },
  'vps-hosting': {
    vi: 'Cấu hình máy chủ',
    en: 'Server configuration',
    cs: 'Konfigurace serveru',
  },
  'real-estate-projects': {
    vi: 'Thông tin dự án & pháp lý',
    en: 'Project & legal details',
    cs: 'Parametry projektu a právní stav',
  },
  'real-estate-developers': {
    vi: 'Hồ sơ chủ đầu tư',
    en: 'Developer profile',
    cs: 'Profil developera',
  },
  'real-estate-contractors': {
    vi: 'Năng lực nhà thầu',
    en: 'Contractor profile',
    cs: 'Profil dodavatele stavby',
  },
  'property-management': {
    vi: 'Hồ sơ đơn vị vận hành',
    en: 'Management company profile',
    cs: 'Profil správce nemovitostí',
  },
  chains: {
    vi: 'Hồ sơ chuỗi thương hiệu',
    en: 'Chain brand profile',
    cs: 'Profil řetězce značek',
  },
  banks: {
    vi: 'Hồ sơ ngân hàng',
    en: 'Bank profile',
    cs: 'Profil banky',
  },
  'bank-branches': {
    vi: 'Thông tin điểm giao dịch',
    en: 'Branch details',
    cs: 'Parametry pobočky',
  },
  'hosting-providers': {
    vi: 'Hồ sơ nhà cung cấp Hosting & Cloud',
    en: 'Hosting & Cloud provider profile',
    cs: 'Profil poskytovatele hostingu a cloudu',
  },
  'telecom-providers': {
    vi: 'Hồ sơ nhà mạng & Viễn thông',
    en: 'Telecom & ISP provider profile',
    cs: 'Profil telekomunikačního operátora',
  },
  'hospitals-clinics': {
    vi: 'Thông tin bệnh viện & phòng khám',
    en: 'Hospital & clinic details',
    cs: 'Informace o nemocnici a klinice',
  },
  schools: {
    vi: 'Thông tin trường học',
    en: 'School details',
    cs: 'Informace o škole',
  },
  cosmetics: {
    vi: 'Thành phần & phù hợp da',
    en: 'Formula & skin profile',
    cs: 'Složení a typ pleti',
  },
  'mother-baby': {
    vi: 'Thông tin sản phẩm mẹ & bé',
    en: 'Product details',
    cs: 'Parametry produktu',
  },
  supplements: {
    vi: 'Công dụng & dạng bào chế',
    en: 'Formulation & benefits',
    cs: 'Složení a účinky',
  },
  restaurants: {
    vi: 'Thông tin ẩm thực & dịch vụ',
    en: 'Dining & service details',
    cs: 'Kuchyně a služby',
  },
  cafes: {
    vi: 'Không gian & tiện ích quán',
    en: 'Cafe style & amenities',
    cs: 'Styl kavárny a vybavení',
  },
  hotels: {
    vi: 'Thông tin lưu trú & tiện nghi',
    en: 'Hotel & room details',
    cs: 'Parametry hotelu a vybavení',
  },
  homestays: {
    vi: 'Thông tin chỗ nghỉ & tiện nghi',
    en: 'Homestay & lodging details',
    cs: 'Ubytování a vybavení',
  },
  'dental-clinics': {
    vi: 'Dịch vụ & trang thiết bị nha khoa',
    en: 'Dental services & equipment',
    cs: 'Stomatologické služby a vybavení',
  },
  'gyms-fitness': {
    vi: 'Chương trình tập & tiện ích',
    en: 'Training & facilities',
    cs: 'Tréninkové programy a zázemí',
  },
  'spas-aesthetics': {
    vi: 'Liệu trình & tiện ích',
    en: 'Treatments & amenities',
    cs: 'Procedury a vybavení',
  },
  'english-centers': {
    vi: 'Chương trình & hình thức học',
    en: 'Programs & learning modes',
    cs: 'Kurzy a forma výuky',
  },
};

const DEFAULT_GROUP_HEADING: LocalizedText = {
  vi: 'Thông số đặc trưng',
  en: 'Category specifications',
  cs: 'Specifikace kategorie',
};

const SECTION_EYEBROW: LocalizedText = {
  vi: 'Thông số theo từng danh mục',
  en: 'Category-specific specifications',
  cs: 'Parametry podle kategorie',
};

const NUMBER_FORMATTERS: Record<RateLocale, Intl.NumberFormat> = {
  vi: new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 3 }),
  en: new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 }),
  cs: new Intl.NumberFormat('cs-CZ', { maximumFractionDigits: 3 }),
};

const UPPERCASE_KEY_TOKENS = new Set([
  'btu',
  'hp',
  'rpm',
  'hz',
  'db',
  'gb',
  'tb',
  'mb',
  'ram',
  'rom',
  'ssd',
  'nvme',
  'cpu',
  'vcpu',
  'gpu',
  'usb',
  'pd',
  'hdmi',
  'dp',
  'vga',
  'wifi',
  'ibis',
  'ois',
  'spf',
  'pa',
  'otc',
  'fx',
  'vnd',
  'cadr',
  'hepa',
  'led',
  'oled',
  'qled',
  'lcd',
  'ips',
  'va',
  'hdr',
  'tv',
  'os',
  'mp',
  'ms',
  'm2',
  'm3h',
  'pm25',
  'ac',
  'dc',
  'ip',
]);

// Lowercase technical/unit abbreviations that should not trigger `lang="en"`.
const NON_ENGLISH_PROSE_TOKENS = new Set([
  'mm',
  'cm',
  'nm',
  'ml',
  'mg',
  'mcg',
  'kg',
  'iu',
  'kcal',
  'mah',
  'wh',
  'hz',
  'khz',
  'mhz',
  'ghz',
  'fps',
  'db',
  'dba',
  'ms',
  'mp',
  'gb',
  'tb',
  'mb',
  'kb',
  'mbps',
  'gbps',
  'tbps',
  'btu',
  'hp',
  'rpm',
  'inch',
  'in',
  'pcs',
  'ks',
  'vcpu',
  'nvme',
  'ssd',
  'hdd',
  'kvm',
  'ips',
  'va',
  'oled',
  'qled',
  'lcd',
  'led',
  'hdr',
  'usb',
  'hdmi',
  'srgb',
  'ntsc',
  'cmos',
  'ibis',
  'ois',
  'spf',
  'pa',
  'otc',
  'webos',
  'tizen',
  'vidaa',
  'hepa',
  'uv',
  'ph',
  'bha',
  'aha',
  'pha',
  'dha',
  'epa',
  'ala',
  'visa',
  'jcb',
  'amex',
  'mastercard',
  'ddr',
  'pcie',
  'min',
  'max',
  'pro',
  'air',
  'plus',
  'mini',
  'ultra',
]);

export const CUSTOM_FIELD_KEY_ALIASES: Readonly<Record<string, string>> = {
  btu: 'capacity_btu',
  cooling_ways: 'two_way',
  fridge_style: 'door_style',
  coverage_m2: 'room_area_m2',
  hepa_grade: 'filter_grades',
  project_type: 'property_type',
  land_area_ha: 'total_area_ha',
  construction_density_pct: 'building_density_pct',
  building_count: 'total_towers',
  primary_segments: 'primary_segment',
  specialty_scope: 'specialty',
  operation_standard: 'operating_standard',
  has_atm_24_7: 'atm_24_7',
  has_cdm: 'cdm_deposit',
};

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const DIACRITICS_GLOBAL_RE = /[\u0300-\u036f]/g;
const VI_D_LOWER_GLOBAL_RE = /đ/g;
const VI_D_UPPER_GLOBAL_RE = /Đ/g;
const NON_ALNUM_GLOBAL_RE = /[^a-z0-9]+/g;
const UNICODE_LETTERS_GLOBAL_RE = /\p{L}+/gu;
const LOWERCASE_ASCII_WORD_RE = /^[a-z]{2,}$/;
const FINITE_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const ENUM_SPLIT_RE = /[,;]/;

const STAGE_PREFIX: LocalizedText = {
  vi: 'Số',
  en: 'Stage',
  cs: 'Stupeň',
};

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  if (typeof key === 'string' && UNSAFE_KEYS.has(key)) return;
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

const MAX_CUSTOM_FIELD_ABS_NUMBER = 1e15;
const MAX_DISPLAY_ARRAY_ITEMS = 256;
const MAX_ORDER_KEYS = 1024;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function safeFiniteNumber(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    Math.abs(value) > MAX_CUSTOM_FIELD_ABS_NUMBER
  ) {
    return null;
  }
  return normalizeZero(value);
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function safeNormalizeLocale(locale: unknown): RateLocale {
  if (typeof locale !== 'string') return normalizeRateLocale(undefined);
  return normalizeRateLocale(sanitizeLoneSurrogates(locale));
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function forEachOwnArrayItem(
  raw: unknown,
  visitor: (item: unknown) => boolean | void
): void {
  if (!safeIsArray(raw)) return;
  const length = safeArrayLength(raw);
  if (length === 0) return;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let item: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      item = raw[Number(key)];
    } catch {
      continue;
    }
    if (visitor(item) === false) break;
  }
}

function ownMetaProp<K extends keyof CustomFieldMeta>(
  meta: CustomFieldMeta | undefined,
  prop: K
): CustomFieldMeta[K] | undefined {
  if (!meta) return undefined;
  return Object.hasOwn(meta, prop) ? meta[prop] : undefined;
}

interface EnumPart {
  readonly text: string;
  readonly localized: boolean;
}

function createEnumPart(text: string, localized: boolean): EnumPart {
  const part = {} as { text: string; localized: boolean };
  setOwnProperty(part, 'text', text);
  setOwnProperty(part, 'localized', localized);
  return part;
}

function createFormattedValue(
  value: string,
  lang?: 'en' | 'vi',
  numericValue?: number,
  higherIsBetter?: boolean
): Omit<CustomFieldDisplayRow, 'key' | 'label'> {
  const result = {} as {
    value: string;
    lang?: 'en' | 'vi';
    numericValue?: number;
    higherIsBetter?: boolean;
  };
  setOwnProperty(result, 'value', value);
  if (lang !== undefined) {
    setOwnProperty(result, 'lang', lang);
  }
  if (numericValue !== undefined) {
    setOwnProperty(result, 'numericValue', numericValue);
  }
  if (higherIsBetter !== undefined) {
    setOwnProperty(result, 'higherIsBetter', higherIsBetter);
  }
  return result;
}

function createDisplayRow(
  key: string,
  label: string,
  formatted: Omit<CustomFieldDisplayRow, 'key' | 'label'>
): CustomFieldDisplayRow {
  const row = {} as {
    key: string;
    label: string;
    value: string;
    lang?: 'en' | 'vi';
    numericValue?: number;
    higherIsBetter?: boolean;
  };
  setOwnProperty(row, 'key', key);
  setOwnProperty(row, 'label', label);
  setOwnProperty(row, 'value', formatted.value);
  if (Object.hasOwn(formatted, 'lang') && formatted.lang !== undefined) {
    setOwnProperty(row, 'lang', formatted.lang);
  }
  if (
    Object.hasOwn(formatted, 'numericValue') &&
    formatted.numericValue !== undefined
  ) {
    setOwnProperty(row, 'numericValue', formatted.numericValue);
  }
  if (
    Object.hasOwn(formatted, 'higherIsBetter') &&
    formatted.higherIsBetter !== undefined
  ) {
    setOwnProperty(row, 'higherIsBetter', formatted.higherIsBetter);
  }
  return row;
}

function createExportRow(
  groupTitle: string,
  label: string,
  value: string
): CustomFieldExportRow {
  const tuple = [] as unknown as CustomFieldExportRow;
  setOwnProperty(tuple, 0, groupTitle);
  setOwnProperty(tuple, 1, label);
  setOwnProperty(tuple, 2, value);
  return tuple;
}

function canonicalAliasKey(key: string): string {
  if (UNSAFE_KEYS.has(key)) return key;
  return Object.hasOwn(CUSTOM_FIELD_KEY_ALIASES, key)
    ? CUSTOM_FIELD_KEY_ALIASES[key]!
    : key;
}

function ownMeta(key: string): CustomFieldMeta | undefined {
  if (UNSAFE_KEYS.has(key)) return undefined;
  if (Object.hasOwn(CUSTOM_FIELD_METADATA, key)) {
    return CUSTOM_FIELD_METADATA[key];
  }
  const alias = canonicalAliasKey(key);
  if (UNSAFE_KEYS.has(alias)) return undefined;
  return Object.hasOwn(CUSTOM_FIELD_METADATA, alias)
    ? CUSTOM_FIELD_METADATA[alias]
    : undefined;
}

function ownRecord<T>(
  record: Readonly<Record<string, T>> | undefined,
  key: string
): T | undefined {
  if (!record || UNSAFE_KEYS.has(key)) return undefined;
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

const MAX_DISPLAY_REGEX_INPUT_LEN = 500;

function normalizeLookupToken(raw: string): string {
  return trimOuterChars(
    truncateUtf16Safe(
      sanitizeLoneSurrogates(raw).trim(),
      MAX_DISPLAY_REGEX_INPUT_LEN
    )
      .normalize('NFKD')
      .replace(DIACRITICS_GLOBAL_RE, '')
      .replace(VI_D_LOWER_GLOBAL_RE, 'd')
      .replace(VI_D_UPPER_GLOBAL_RE, 'D')
      .toLowerCase()
      .replace(NON_ALNUM_GLOBAL_RE, '_'),
    '_'
  );
}

function formatLocaleNumber(value: number, locale: RateLocale): string {
  return NUMBER_FORMATTERS[locale].format(normalizeZero(value));
}

function formatVndValue(value: number, locale: RateLocale): string {
  const rounded = normalizeZero(Math.round(value));
  const sep = locale === 'cs' ? NBSP : ' ';
  return `${formatLocaleNumber(rounded, locale)}${sep}₫`;
}

function formatPercentValue(
  value: number,
  locale: RateLocale,
  yearly: boolean
): string {
  const num = formatLocaleNumber(value, locale);
  if (yearly) {
    if (locale === 'vi') return `${num}%/năm`;
    if (locale === 'en') return `${num}%/yr`;
    return `${num}${NBSP}%/rok`;
  }
  return locale === 'cs' ? `${num}${NBSP}%` : `${num}%`;
}

interface CountUnitForms {
  readonly vi: string;
  readonly enOne: string;
  readonly enMany: string;
  readonly csOne: string;
  readonly csFew: string;
  readonly csMany: string;
}

const MONTHS_FORMS: CountUnitForms = {
  vi: 'tháng',
  enOne: 'month',
  enMany: 'months',
  csOne: 'měsíc',
  csFew: 'měsíce',
  csMany: 'měsíců',
};

const DAYS_FORMS: CountUnitForms = {
  vi: 'ngày',
  enOne: 'day',
  enMany: 'days',
  csOne: 'den',
  csFew: 'dny',
  csMany: 'dní',
};

const WEEKS_FORMS: CountUnitForms = {
  vi: 'tuần',
  enOne: 'week',
  enMany: 'weeks',
  csOne: 'týden',
  csFew: 'týdny',
  csMany: 'týdnů',
};

const ROOM_COUNT_FORMS: CountUnitForms = {
  vi: 'phòng',
  enOne: 'room',
  enMany: 'rooms',
  csOne: 'pokoj',
  csFew: 'pokoje',
  csMany: 'pokojů',
};

const BEDROOM_COUNT_FORMS: CountUnitForms = {
  vi: 'phòng ngủ',
  enOne: 'bedroom',
  enMany: 'bedrooms',
  csOne: 'ložnice',
  csFew: 'ložnice',
  csMany: 'ložnic',
};

const MAX_GUESTS_FORMS: CountUnitForms = {
  vi: 'khách',
  enOne: 'guest',
  enMany: 'guests',
  csOne: 'host',
  csFew: 'hosté',
  csMany: 'hostů',
};

function formatCountUnit(
  count: number | null,
  locale: RateLocale,
  forms: CountUnitForms
): string {
  if (locale === 'vi') return forms.vi;
  if (locale === 'en') return count === 1 ? forms.enOne : forms.enMany;
  if (count === 1) return forms.csOne;
  if (count !== null && count >= 2 && count <= 4 && Number.isInteger(count)) {
    return forms.csFew;
  }
  return forms.csMany;
}

function formatMonthsUnit(count: number | null, locale: RateLocale): string {
  return formatCountUnit(count, locale, MONTHS_FORMS);
}

function formatDaysUnit(count: number | null, locale: RateLocale): string {
  return formatCountUnit(count, locale, DAYS_FORMS);
}

function formatWeeksUnit(count: number | null, locale: RateLocale): string {
  return formatCountUnit(count, locale, WEEKS_FORMS);
}

function formatStarCountValue(
  stars: number,
  locale: RateLocale,
  hyphenatedEn: boolean
): string {
  const safeStars = normalizeZero(stars);
  const num = formatLocaleNumber(safeStars, locale);
  const sep = locale === 'cs' ? NBSP : ' ';
  if (locale === 'vi') return `${num} sao`;
  if (locale === 'en') {
    return hyphenatedEn
      ? `${num}-star`
      : `${num} ${safeStars === 1 ? 'star' : 'stars'}`;
  }
  if (safeStars === 1) return `${num}${sep}hvězdička`;
  if (safeStars >= 2 && safeStars <= 4 && Number.isInteger(safeStars)) {
    return `${num}${sep}hvězdičky`;
  }
  return `${num}${sep}hvězdiček`;
}

function detectRawStringLang(
  text: string,
  pageLocale: RateLocale
): 'en' | 'vi' | undefined {
  const bounded = truncateUtf16Safe(text, MAX_DISPLAY_REGEX_INPUT_LEN);
  if (isVietnamese(bounded)) {
    return pageLocale === 'vi' ? undefined : 'vi';
  }
  if (pageLocale === 'en') return undefined;
  const words = bounded.match(UNICODE_LETTERS_GLOBAL_RE);
  if (!words) return undefined;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (
      LOWERCASE_ASCII_WORD_RE.test(word) &&
      !NON_ENGLISH_PROSE_TOKENS.has(word)
    ) {
      return 'en';
    }
  }
  return undefined;
}

/**
 * Safe sentence-case fallback label for any future `snake_case` custom field
 * not yet registered in `CUSTOM_FIELD_METADATA`.
 */
export function humanizeCustomFieldKey(key: string): string {
  if (typeof key !== 'string') return '';
  const clean = truncateUtf16Safe(sanitizeLoneSurrogates(key), 256);
  const rawParts = clean.split('_');
  const formatted: string[] = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    const part = rawParts[i]!;
    if (!part) continue;
    if (part === 'pm25') {
      appendItem(formatted, 'PM2.5');
    } else if (UPPERCASE_KEY_TOKENS.has(part)) {
      appendItem(formatted, part.toUpperCase());
    } else if (formatted.length === 0) {
      const firstCp = part.codePointAt(0);
      const firstLen = firstCp !== undefined && firstCp > 0xffff ? 2 : 1;
      appendItem(
        formatted,
        part.slice(0, firstLen).toUpperCase() + part.slice(firstLen)
      );
    } else {
      appendItem(formatted, part);
    }
  }
  return formatted.length === 0 ? clean : formatted.join(' ');
}

/**
 * Localized heading for the custom-fields spec group (no leading digit, no `(`
 * in Vietnamese, sentence case across `vi`/`en`/`cs`).
 */
export function customFieldsGroupHeading(
  locale?: string | null,
  categorySlug?: string | null
): string {
  const lang = safeNormalizeLocale(locale);
  const slug =
    typeof categorySlug === 'string'
      ? sanitizeLoneSurrogates(categorySlug).trim().toLowerCase()
      : '';
  const heading = ownRecord(CATEGORY_GROUP_HEADINGS, slug);
  return (heading ?? DEFAULT_GROUP_HEADING)[lang];
}

/**
 * Neutral section eyebrow for non-core-tech Wave E1-E6 categories that display
 * structured `custom_fields` instead of phone-shaped GSMArena/PhoneArena groups.
 */
export function customFieldsSectionEyebrow(locale?: string | null): string {
  return SECTION_EYEBROW[safeNormalizeLocale(locale)];
}

/** Localized display label for a single canonical or fallback `custom_fields` key. */
export function customFieldLabel(key: string, locale?: string | null): string {
  if (typeof key !== 'string') return '';
  const cleanKey = sanitizeLoneSurrogates(key);
  const lang = safeNormalizeLocale(locale);
  const meta = ownMeta(cleanKey);
  return meta ? meta.labels[lang] : humanizeCustomFieldKey(cleanKey);
}

function collectOrderKey(
  item: unknown,
  seen: Set<string>,
  unique: string[]
): void {
  if (typeof item !== 'string') return;
  const clean = sanitizeLoneSurrogates(item);
  if (seen.has(clean)) return;
  seen.add(clean);
  appendItem(unique, clean);
}

/** Orders `custom_fields` keys by per-category canonical order first, then alphabetically. */
export function orderCustomFieldKeys(
  keys: Iterable<string>,
  categorySlug?: string | null
): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  if (safeIsArray(keys)) {
    let scanned = 0;
    forEachOwnArrayItem(keys, (item) => {
      if (scanned >= MAX_ORDER_KEYS) return false;
      scanned += 1;
      collectOrderKey(item, seen, unique);
    });
  } else if (keys !== null && typeof keys === 'object') {
    try {
      const iterFn = (keys as Partial<Iterable<unknown>>)[Symbol.iterator];
      if (typeof iterFn === 'function') {
        let scanned = 0;
        for (const item of keys) {
          if (scanned >= MAX_ORDER_KEYS) break;
          scanned += 1;
          collectOrderKey(item, seen, unique);
        }
      }
    } catch {
      // Ignore revoked Proxies or throwing iterators.
    }
  }
  const slug =
    typeof categorySlug === 'string'
      ? sanitizeLoneSurrogates(categorySlug).trim().toLowerCase()
      : '';
  const canonical = ownRecord(CATEGORY_CUSTOM_FIELD_ORDER, slug);
  const rank = new Map<string, number>();
  if (canonical) {
    for (let i = 0; i < canonical.length; i += 1) {
      rank.set(canonical[i]!, i);
    }
  }
  unique.sort((a, b) => {
    const ra = rank.get(canonicalAliasKey(a));
    const rb = rank.get(canonicalAliasKey(b));
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.localeCompare(b);
  });
  return unique;
}

function parseFiniteNumericValue(value: CustomFieldValue): number | null {
  if (typeof value === 'number') {
    return safeFiniteNumber(value);
  }
  if (typeof value === 'string') {
    const trimmed = sanitizeLoneSurrogates(value).trim();
    if (trimmed.length === 0 || trimmed.length > MAX_DISPLAY_REGEX_INPUT_LEN) {
      return null;
    }
    const normalized = trimmed.replace(',', '.');
    if (FINITE_DECIMAL_RE.test(normalized)) {
      return safeFiniteNumber(Number(normalized));
    }
  }
  return null;
}

function parseEnergyRatingNumber(
  raw: CustomFieldValue,
  regexSafeStr: string | null
): number | null {
  if (typeof raw === 'number') {
    return safeFiniteNumber(raw);
  }
  if (regexSafeStr !== null) {
    const m = ENERGY_RATING_RE.exec(regexSafeStr);
    if (m?.[1]) {
      return safeFiniteNumber(Number(m[1].replace(',', '.')));
    }
  }
  return null;
}

function formatTenorUnitMatch(
  match: RegExpExecArray | null,
  locale: RateLocale,
  unitFn: (n: number | null, loc: RateLocale) => string
): string | null {
  if (!match?.[1]) return null;
  const safeStart = safeFiniteNumber(Number(match[1].replace(',', '.')));
  const safeEnd = match[2]
    ? safeFiniteNumber(Number(match[2].replace(',', '.')))
    : null;
  if (safeStart === null || (match[2] !== undefined && safeEnd === null)) {
    return null;
  }
  const sep = locale === 'cs' ? NBSP : ' ';
  const numText =
    safeEnd !== null
      ? `${formatLocaleNumber(safeStart, locale)}-${formatLocaleNumber(safeEnd, locale)}`
      : formatLocaleNumber(safeStart, locale);
  return `${numText}${sep}${unitFn(safeEnd ?? safeStart, locale)}`;
}

function formatEnumItem(
  rawItem: string,
  enumMap: Readonly<Record<string, LocalizedText>>,
  locale: RateLocale
): EnumPart {
  const cleanItem = sanitizeLoneSurrogates(rawItem);
  const token = normalizeLookupToken(cleanItem);
  const entry = ownRecord(enumMap, token);
  if (entry) {
    return createEnumPart(entry[locale], true);
  }
  return createEnumPart(cleanItem, false);
}

function finalizeResolvedEnumParts(
  resolvedParts: ReadonlyArray<EnumPart>,
  locale: RateLocale
): Omit<CustomFieldDisplayRow, 'key' | 'label'> {
  const allTexts: string[] = [];
  const rawTexts: string[] = [];
  for (let i = 0; i < resolvedParts.length; i += 1) {
    const part = resolvedParts[i]!;
    appendItem(allTexts, part.text);
    if (!part.localized) {
      appendItem(rawTexts, part.text);
    }
  }
  const text = allTexts.join(', ');
  const rawOnly = rawTexts.join(', ');
  const lang = rawOnly ? detectRawStringLang(rawOnly, locale) : undefined;
  return createFormattedValue(text, lang);
}

const ENERGY_RATING_RE =
  /^(\d+(?:[.,]\d+)?)(?:\s{0,4}(?:sao|stars?|hv[eě]zdi[cč](?:ka|ky|ek)))?$/iu;
const FORMULA_STAGE_RE = /^(?:s[oố]|stage|step)\s{0,2}([0-5])$/iu;
const AGE_MONTHS_RANGE_RE =
  /^(\d+(?:[.,]\d+)?)(?:\s{0,4}(?:-|đến|to)\s{0,4}(\d+(?:[.,]\d+)?)|(\+))(?:\s{0,4}(?:tháng|thang|months?|m|měsíc[ůe]?))?$/iu;
const AGE_MONTHS_SINGLE_RE =
  /^(\d+(?:[.,]\d+)?)(?:\s{0,4}(?:tháng|thang|months?|m|měsíc[ůe]?))?$/iu;
const BANDWIDTH_UNLIMITED_PAREN_RE =
  /^(unlimited|unmetered|kh[oô]ng\s{1,4}gi[oớ]i\s{1,4}h[aạ]n)\s{0,4}\(([^()]{1,80})\)$/iu;
const TENOR_MONTHS_RE =
  /^(\d+(?:[.,]\d+)?)(?:\s{0,4}-\s{0,4}(\d+(?:[.,]\d+)?))?\s{0,4}(?:tháng|thang|months?)$/iu;
const TENOR_DAYS_RE =
  /^(\d+(?:[.,]\d+)?)(?:\s{0,4}-\s{0,4}(\d+(?:[.,]\d+)?))?\s{0,4}(?:ngày|ngay|days?)$/iu;
const TENOR_WEEKS_RE =
  /^(\d+(?:[.,]\d+)?)(?:\s{0,4}-\s{0,4}(\d+(?:[.,]\d+)?))?\s{0,4}(?:tuần|tuan|weeks?)$/iu;

/** Fields that hold a city (or a list of cities) in the stored Vietnamese. */
const CITY_NAME_KEYS: ReadonlySet<string> = new Set([
  'datacenter_location',
  'datacenter_locations',
  'headquarters',
  'headquarters_city',
]);

function formatCustomFieldValue(
  key: string,
  raw: CustomFieldValue,
  locale: RateLocale
): Omit<CustomFieldDisplayRow, 'key' | 'label'> | null {
  const meta = ownMeta(key);
  const kind = ownMetaProp(meta, 'kind');
  const unit = ownMetaProp(meta, 'unit');
  const boolLabels = ownMetaProp(meta, 'boolLabels');
  const enumMap = ownMetaProp(meta, 'enumMap');
  const higherIsBetter = ownMetaProp(meta, 'higherIsBetter');

  const cleanStr = typeof raw === 'string' ? sanitizeLoneSurrogates(raw) : null;
  const trimmedStr = cleanStr !== null ? cleanStr.trim() : null;

  if (boolLabels === TWO_WAY_LABELS) {
    if (raw === 2) return createFormattedValue(TWO_WAY_LABELS.true[locale]);
    if (raw === 1) return createFormattedValue(TWO_WAY_LABELS.false[locale]);
    if (trimmedStr !== null) {
      const norm = normalizeLookupToken(trimmedStr);
      if (norm === '2' || norm === '2_way' || norm === 'two_way') {
        return createFormattedValue(TWO_WAY_LABELS.true[locale]);
      }
      if (norm === '1' || norm === '1_way' || norm === 'one_way') {
        return createFormattedValue(TWO_WAY_LABELS.false[locale]);
      }
    }
  }

  if (typeof raw === 'boolean') {
    const labels = boolLabels ?? YES_NO_LABELS;
    return createFormattedValue(
      raw ? labels.true[locale] : labels.false[locale]
    );
  }

  if (trimmedStr !== null && trimmedStr.length === 0) return null;
  const regexSafeStr =
    trimmedStr !== null && trimmedStr.length <= MAX_DISPLAY_REGEX_INPUT_LEN
      ? trimmedStr
      : null;

  if (kind === 'energy_rating' || kind === 'star_tier') {
    const numeric = parseEnergyRatingNumber(raw, regexSafeStr);
    if (numeric !== null && numeric > 0) {
      return createFormattedValue(
        formatStarCountValue(numeric, locale, kind === 'star_tier'),
        undefined,
        numeric,
        true
      );
    }
  }

  if (kind === 'vnd') {
    const num = parseFiniteNumericValue(raw);
    if (num !== null) {
      return createFormattedValue(
        formatVndValue(num, locale),
        undefined,
        higherIsBetter !== undefined ? num : undefined,
        higherIsBetter
      );
    }
  }

  if (kind === 'percent' || kind === 'percent_yearly') {
    const num = parseFiniteNumericValue(raw);
    if (num !== null) {
      return createFormattedValue(
        formatPercentValue(num, locale, kind === 'percent_yearly'),
        undefined,
        higherIsBetter !== undefined ? num : undefined,
        higherIsBetter
      );
    }
  }

  if (kind === 'months') {
    const num = parseFiniteNumericValue(raw);
    if (num !== null) {
      const sep = locale === 'cs' ? NBSP : ' ';
      return createFormattedValue(
        `${formatLocaleNumber(num, locale)}${sep}${formatMonthsUnit(num, locale)}`
      );
    }
  }

  if (kind === 'age_months') {
    const rawNum = safeFiniteNumber(raw);
    if (rawNum !== null) {
      const sep = locale === 'cs' ? NBSP : ' ';
      return createFormattedValue(
        `${formatLocaleNumber(rawNum, locale)}${sep}${formatMonthsUnit(rawNum, locale)}`
      );
    }
    if (regexSafeStr !== null) {
      const rangeMatch = AGE_MONTHS_RANGE_RE.exec(regexSafeStr);
      if (rangeMatch?.[1]) {
        const safeStart = safeFiniteNumber(
          Number(rangeMatch[1].replace(',', '.'))
        );
        const safeEnd = rangeMatch[2]
          ? safeFiniteNumber(Number(rangeMatch[2].replace(',', '.')))
          : null;
        if (
          safeStart !== null &&
          (rangeMatch[2] === undefined || safeEnd !== null)
        ) {
          const isPlus = Boolean(rangeMatch[3]);
          const sep = locale === 'cs' ? NBSP : ' ';
          const rangeText =
            safeEnd !== null
              ? `${formatLocaleNumber(safeStart, locale)}-${formatLocaleNumber(safeEnd, locale)}`
              : isPlus
                ? `${formatLocaleNumber(safeStart, locale)}+`
                : formatLocaleNumber(safeStart, locale);
          return createFormattedValue(
            `${rangeText}${sep}${formatMonthsUnit(safeEnd ?? safeStart, locale)}`
          );
        }
      }
      const singleMatch = AGE_MONTHS_SINGLE_RE.exec(regexSafeStr);
      if (singleMatch?.[1]) {
        const safeSingle = safeFiniteNumber(
          Number(singleMatch[1].replace(',', '.'))
        );
        if (safeSingle !== null) {
          const sep = locale === 'cs' ? NBSP : ' ';
          return createFormattedValue(
            `${formatLocaleNumber(safeSingle, locale)}${sep}${formatMonthsUnit(safeSingle, locale)}`
          );
        }
      }
    }
  }

  if (kind === 'number') {
    const num = parseFiniteNumericValue(raw);
    if (num !== null) {
      const unitText =
        typeof unit === 'string'
          ? unit
          : typeof unit === 'function'
            ? unit(num, locale)
            : unit
              ? unit[locale]
              : '';
      const sep = locale === 'cs' ? NBSP : ' ';
      const value = unitText
        ? `${formatLocaleNumber(num, locale)}${sep}${unitText}`
        : formatLocaleNumber(num, locale);
      return createFormattedValue(
        value,
        undefined,
        higherIsBetter !== undefined ? num : undefined,
        higherIsBetter
      );
    }
  }

  if (kind === 'country') {
    if (trimmedStr !== null) {
      const resolved = formatEnumItem(trimmedStr, ORIGIN_COUNTRY_ENUM, locale);
      const lang = resolved.localized
        ? undefined
        : detectRawStringLang(resolved.text, locale);
      return createFormattedValue(resolved.text, lang);
    }
  }

  if (kind === 'enum' && enumMap) {
    if (trimmedStr !== null) {
      // Whole-string lookup first so fractions/rates like "1/1.3-inch" or
      // "2GB/ngày" are never split or mangled.
      const whole = formatEnumItem(trimmedStr, enumMap, locale);
      if (whole.localized) {
        return createFormattedValue(whole.text);
      }

      if (key === 'bandwidth' && regexSafeStr !== null) {
        const bwMatch = BANDWIDTH_UNLIMITED_PAREN_RE.exec(regexSafeStr);
        if (bwMatch?.[1] && bwMatch[2] !== undefined) {
          const prefixKey =
            bwMatch[1].toLowerCase() === 'unmetered'
              ? 'unmetered'
              : 'unlimited';
          const prefixEntry = ownRecord(BANDWIDTH_ENUM, prefixKey);
          if (prefixEntry) {
            const prefixText = prefixEntry[locale];
            const inner = bwMatch[2].trim();
            const text = inner ? `${prefixText} (${inner})` : prefixText;
            return createFormattedValue(text);
          }
        }
      }

      // Multi-value enums split strictly on comma/semicolon (never `/`), and
      // only rewrite when at least one part matched the enum dictionary.
      const splitParts = trimmedStr.split(ENUM_SPLIT_RE);
      const parts: string[] = [];
      for (
        let i = 0;
        i < splitParts.length && parts.length < MAX_DISPLAY_ARRAY_ITEMS;
        i += 1
      ) {
        const p = splitParts[i]!.trim();
        if (p) appendItem(parts, p);
      }
      if (parts.length > 1) {
        const resolvedParts: EnumPart[] = [];
        let anyLocalized = false;
        for (let i = 0; i < parts.length; i += 1) {
          const resolved = formatEnumItem(parts[i]!, enumMap, locale);
          if (resolved.localized) anyLocalized = true;
          appendItem(resolvedParts, resolved);
        }
        if (anyLocalized) {
          return finalizeResolvedEnumParts(resolvedParts, locale);
        }
      }

      const lang = detectRawStringLang(trimmedStr, locale);
      return createFormattedValue(trimmedStr, lang);
    }
    if (safeIsArray(raw)) {
      const resolvedParts: EnumPart[] = [];
      forEachOwnArrayItem(raw, (item) => {
        if (resolvedParts.length >= MAX_DISPLAY_ARRAY_ITEMS) return false;
        if (typeof item !== 'string') return;
        const cleanItem = sanitizeLoneSurrogates(item).trim();
        if (!cleanItem) return;
        appendItem(resolvedParts, formatEnumItem(cleanItem, enumMap, locale));
      });
      if (resolvedParts.length === 0) return null;
      return finalizeResolvedEnumParts(resolvedParts, locale);
    }
  }

  if (safeIsArray(raw)) {
    const items: string[] = [];
    forEachOwnArrayItem(raw, (item) => {
      if (items.length >= MAX_DISPLAY_ARRAY_ITEMS) return false;
      if (typeof item !== 'string') return;
      const cleanItem = sanitizeLoneSurrogates(item).trim();
      if (!cleanItem) return;
      appendItem(items, cleanItem);
    });
    if (items.length === 0) return null;
    const joined = items.join(', ');
    const text = CITY_NAME_KEYS.has(key)
      ? localizeVietnamCityNames(joined, locale)
      : joined;
    const lang = detectRawStringLang(text, locale);
    return createFormattedValue(text, lang);
  }

  if (typeof raw === 'number') {
    const safeNum = safeFiniteNumber(raw);
    if (safeNum === null) return null;
    if (
      (key === 'established_year' ||
        key === 'founded_year' ||
        key === 'handover_year') &&
      Number.isInteger(safeNum) &&
      safeNum >= 1800 &&
      safeNum <= 2100
    ) {
      return createFormattedValue(String(safeNum), undefined, safeNum);
    }
    return createFormattedValue(
      formatLocaleNumber(safeNum, locale),
      undefined,
      higherIsBetter !== undefined ? safeNum : undefined,
      higherIsBetter
    );
  }

  if (trimmedStr === null) return null;

  // Raw string fallback (including `tenor_label`, `duration`, `formula_stage`, `annual_fee_waiver_rule`, `serving_size`, etc.)
  const textOut = trimmedStr;
  if (key === 'formula_stage' && regexSafeStr !== null) {
    const stageMatch = FORMULA_STAGE_RE.exec(regexSafeStr);
    if (stageMatch?.[1]) {
      return createFormattedValue(`${STAGE_PREFIX[locale]} ${stageMatch[1]}`);
    }
  }
  if ((key === 'tenor_label' || key === 'duration') && regexSafeStr !== null) {
    if (key === 'tenor_label') {
      // en and cs read the tenor from the one bank-savings formatter
      // (`No term`, `12 months`, `Under 1 month`, DOS/Rate#2635); vi keeps
      // the stored words below.
      const localizedLabel = localizeBankTenorLabel(regexSafeStr, locale);
      if (localizedLabel) return createFormattedValue(localizedLabel);
      const tenorNorm = normalizeLookupToken(regexSafeStr);
      if (tenorNorm === 'khong_ky_han' || tenorNorm === 'non_term') {
        return createFormattedValue('Không kỳ hạn');
      }
    }
    const localizedTenor =
      formatTenorUnitMatch(
        TENOR_MONTHS_RE.exec(regexSafeStr),
        locale,
        formatMonthsUnit
      ) ??
      formatTenorUnitMatch(
        TENOR_WEEKS_RE.exec(regexSafeStr),
        locale,
        formatWeeksUnit
      ) ??
      formatTenorUnitMatch(
        TENOR_DAYS_RE.exec(regexSafeStr),
        locale,
        formatDaysUnit
      );
    if (localizedTenor) {
      return createFormattedValue(localizedTenor);
    }
  }

  // The product line of a bank-savings account is stored in Vietnamese
  // (`Tiết kiệm tại quầy`); en and cs read its known words (DOS/Rate#2635).
  // A hosting provider's datacenter location is stored as `Hà Nội / TP.HCM`;
  // en and cs read the city names (DOS/Rate#2798, #2804).
  const shownText =
    key === 'product_line'
      ? localizeBankSavingsText(textOut, locale)
      : CITY_NAME_KEYS.has(key)
        ? localizeVietnamCityNames(textOut, locale)
        : textOut;
  const lang = detectRawStringLang(shownText, locale);
  return createFormattedValue(shownText, lang);
}

/**
 * Formats a single sanitized `(key, value)` entry for detail or compare rendering.
 * Returns `null` when the entry cannot be rendered.
 */
export function formatCustomFieldEntry(
  key: string,
  rawValue: CustomFieldValue | undefined,
  locale?: string | null
): CustomFieldDisplayRow | null {
  if (typeof key !== 'string') return null;
  const cleanKey = sanitizeLoneSurrogates(key);
  if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) return null;
  if (rawValue === undefined || rawValue === null) return null;
  if (
    typeof rawValue !== 'string' &&
    typeof rawValue !== 'number' &&
    typeof rawValue !== 'boolean' &&
    !safeIsArray(rawValue)
  ) {
    return null;
  }
  const lang = safeNormalizeLocale(locale);
  const formatted = formatCustomFieldValue(cleanKey, rawValue, lang);
  if (!formatted || !formatted.value.trim()) return null;
  return createDisplayRow(
    cleanKey,
    customFieldLabel(cleanKey, lang),
    formatted
  );
}

/**
 * Builds ordered, localized display rows for `specifications.custom_fields`.
 * Returns `[]` when `customFields` is empty or undefined (zero smartphone overhead).
 */
export function buildCustomFieldDisplayRows(
  customFields: CustomFields | Record<string, unknown> | null | undefined,
  categorySlug?: string | null,
  locale?: string | null
): CustomFieldDisplayRow[] {
  if (!isPlainRecord(customFields)) return [];
  const safe = sanitizeCustomFields(customFields);
  if (!safe) return [];
  const lang = safeNormalizeLocale(locale);
  const orderedKeys = orderCustomFieldKeys(Object.keys(safe), categorySlug);
  const rows: CustomFieldDisplayRow[] = [];
  for (let i = 0; i < orderedKeys.length; i += 1) {
    const key = orderedKeys[i]!;
    if (INTERNAL_CUSTOM_FIELD_KEYS.has(key) || UNSAFE_KEYS.has(key)) continue;
    if (!Object.hasOwn(safe, key)) continue;
    const row = formatCustomFieldEntry(key, safe[key], lang);
    if (row) appendItem(rows, row);
  }
  return rows;
}

/**
 * Builds `[groupHeading, label, value]` export tuples for Markdown and CSV downloads.
 * Returns `[]` when `customFields` is empty or undefined.
 */
export function buildCustomFieldExportRows(
  customFields: CustomFields | Record<string, unknown> | null | undefined,
  categorySlug?: string | null,
  locale?: string | null
): CustomFieldExportRow[] {
  const rows = buildCustomFieldDisplayRows(customFields, categorySlug, locale);
  if (rows.length === 0) return [];
  const groupTitle = customFieldsGroupHeading(locale, categorySlug);
  const out: CustomFieldExportRow[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    appendItem(out, createExportRow(groupTitle, row.label, row.value));
  }
  return out;
}

/** Returns compare direction (`true`/`false`) for a known numeric custom field, or `undefined`. */
export function customFieldHigherIsBetter(key: string): boolean | undefined {
  if (typeof key !== 'string') return undefined;
  return ownMetaProp(ownMeta(sanitizeLoneSurrogates(key)), 'higherIsBetter');
}
